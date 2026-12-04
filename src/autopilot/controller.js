'use strict';
/**
 * autopilot/controller.js — the supervised Autopilot worker (§B10, plan R1, R3, R4, R8).
 *
 * createController(deps) -> controller
 *   ensureRegistered(cfg)   register with the worker supervisor when it is enabled, the master
 *                           switch is on and runState is not 'stopped'. WORKER_ACTIVE = no-op (R4).
 *   tick(ctx)               the supervisor tick; shares the _running mutex with runOnce / harness
 *   runOnce(opts)           one tick outside the schedule (BUSY when the mutex is held)
 *   withMutex(fn)           run fn under the shared mutex (harness)
 *   abortInFlight(reason)   first-reason-wins abort of the current tick / run / harness
 *   beginExternalRun()      register the harness's AbortController as the in-flight one
 *   control(action)         pause | resume | stop | run-now | enable-supervisor (§B10.5)
 *   onConfigChanged(prev, next)  master OFF/ON and intervalMs handling (R4)
 *   status()                in-memory diagnostics (no SQL)
 *
 * Tick pipeline (§B10.2): config -> ensureSchema once -> boot recovery once -> resolution sweep
 * (build time = fleet-freshness lastOkAt, R1) -> detection when due (generations, cfgFp, 30 min)
 * -> scope + feature sweep (R8) -> triggers -> investigate up to maxCasesPerTick -> prune ->
 * throttled autopilot:changed push. An 8-minute budget aborts the tick before the supervisor's
 * 10-minute timeout. No raw timer drives Autopilot; the supervisor schedules every tick.
 *
 * V2 (§4.4, §8.2, §9.2): detection classifies every row through the equipment gate, opens cases
 * under the maxQueued admission bound (held cases stay DETECTED), tags SAFETY_CRITICAL and stores
 * a coverage pass; every running tick adds the equipment sweep, overflow promotion and slice-based
 * triggers; the investigate step is a worker pool (queue.maxStartsPerTick starts, at most
 * queue.maxConcurrent at once).
 *
 * KNOWN LIMITATION: steps 4-6 (resolution sweep, detection pass, equipment sweep, slice triggers)
 * run synchronously on the main process. The opt-in load bench (tests/autopilot-load.bench.test.js) measured
 * an event-loop block of about 0.2 s at 263 rows, 0.56 s at 1,000, 3.8 s at 5,000 and 10 s on the
 * first 5,000-row tick. Chunk the pass or yield between rows before the fleet grows past ~1,000 units.
 *
 * deps: { supervisor, ports, caseStore, schema, config, settingsStore, env, runInvestigation,
 *         limiter, jobs, reason, now, rand, owner, ctx{sendToWindow, pushBubbleNotification},
 *         defer(fn), telemetry, logger }
 */

const crypto = require('crypto');
const {
  STATES: S, WATCHED_KEYS, OPERATIONAL_CADENCE, normUnit, unitIndex, UNIT_KEY_OF, HOUR, MIN,
  SAFETY_LIFECYCLE_REASONS, woSetOf, localDate,
} = require('./constants');
const configMod = require('./config');
const { buildScope, inScopeExisting, vendorOf } = require('./scope');
const { detect, openingRulesApply } = require('./detect');
const { dueTriggers, shouldEvalCheapFp, CHEAP_FP_STATES } = require('./triggers');
const { cheapFp } = require('./fingerprint');
const { scoreV2 } = require('./priority');
const { decisivRef, tireRelevant } = require('./plan');
const { createLimiter } = require('./limiter');
const { classifyEquipment, CLASSES: EQ, EXCLUDED_CLASSES } = require('./equipment');
const coverageMod = require('./coverage');
const slices = require('./slices');
const { nextStart, promotionCount, runBudgetMs } = require('./queue');
const followUp = require('./offsite-followup');
const HVE = require('./hve-escalation');
const fuLedger = require('./fu-ledger');
const fuCommitments = require('./fu-commitments');

let logger;
try { logger = require('../utils/logger')('autopilot'); } catch (_) { logger = { debug() {}, info() {}, warn() {}, error() {} }; }

const WORKER = 'autopilot';
const TICK_BUDGET_MS = 8 * MIN;
const PUSH_THROTTLE_MS = 2000;
const AUTH_NOTICE_SPACING_MS = 2 * HOUR;
const DETECT_KEYS = Object.freeze(['fleetData', 'canonicalState', 'longDwellStore', 'longDwellCsv']);
const EQUIPMENT_PAUSES = new Set(['not_power_unit', 'type_unverified']);
const DTNA_USABLE = new Set(['connected', 'pulling']);
// Off-site follow-up pass (design §B12.3).
const FU_DOC_KEYS = Object.freeze(['fleetData', 'canonicalState', 'decisivCaseCache', 'dtnaCaseCache']);
const FU_DEALER_ACTIONS = new Set(['updateRequest', 'dtnaUpdateRequest', 'proposalText', 'dealerQuestion', 'arrivalDealerNote']);
const FU_RELAY_ACTIONS = new Set(['offsiteUpdate', 'updateRequestRelay', 'arrivalOffsiteUpdate']);
const FU_SUPERSEDE_ACTIONS = new Set(['updateRequest', 'updateRequestRelay', 'dtnaUpdateRequest', 'proposalText']);
// Outside business hours no new pending row is created for these (shadow rows still are).
const FU_HOURS_GATED = new Set(['offsiteUpdate', 'updateRequest', 'dtnaUpdateRequest', 'updateRequestRelay', 'proposalText', 'arrivalOffsiteUpdate', 'arrivalDealerNote',
  'arrivalRequest']);
// arrivalRequest (item 7) goes out on whichever channel routeOf picked: a Relay ref closes on our Relay post, any other on our dealer post.
function _fuOursAt(r, oursD, oursR) {
  if (r.action === 'arrivalRequest') return r.ref && r.ref.refMode === 'relay' ? oursR : oursD;
  if (FU_DEALER_ACTIONS.has(r.action)) return oursD;
  if (FU_RELAY_ACTIONS.has(r.action)) return oursR;
  // decisionNeeded (internal, on no channel) closes on our next post on either channel.
  return r.action === 'decisionNeeded' && (oursD != null || oursR != null) ? Math.max(oursD || 0, oursR || 0) : null;
}

// Same key as offsite-followup.evaluate (journeyKeyOf): 'J:' + the journey id, else the legacy
// workRequestId + ':' + the reply-ref estimate id (or 'none').
function _fuEpisodeKey(row) {
  return followUp.journeyKeyOf(row);
}
function _fuInHours(bh, now) {
  if (!bh || bh.enabled !== true) return true;
  const d = new Date(now);
  const days = Array.isArray(bh.days) ? bh.days : [];
  return days.includes(d.getDay()) && d.getHours() >= bh.start && d.getHours() < bh.end;
}

function _aiCap(cfg) {
  const c = cfg || {};
  if (c.ai && Number.isFinite(c.ai.dailyCap)) return c.ai.dailyCap;
  return Number.isFinite(c.dailyCap) ? c.dailyCap : 0;
}
function _hasCode(reasons, code) { return (Array.isArray(reasons) ? reasons : []).some((r) => (r && typeof r === 'object' ? r.code : r) === code); }

function _staleDays(doc) {
  const n = Number(doc && doc.staleDays);
  return Number.isFinite(n) ? Math.min(30, Math.max(1, Math.round(n))) : 3;
}

function createController(deps) {
  const d = deps || {};
  const supervisor = d.supervisor || require('../workers/supervisor');
  const cs = d.caseStore || require('./case-store');
  const schema = d.schema || require('./schema');
  const jobs = d.jobs || require('../jobs');
  const runInvestigation = d.runInvestigation || require('./investigate').runInvestigation;
  const clock = typeof d.now === 'function' ? d.now : Date.now;
  const rand = typeof d.rand === 'function' ? d.rand : Math.random;
  const owner = d.owner || ('autopilot:' + process.pid + ':' + crypto.randomBytes(4).toString('hex'));
  const defer = typeof d.defer === 'function' ? d.defer : (fn) => setImmediate(fn);
  const log = d.logger || logger;
  let telemetry = d.telemetry;
  if (telemetry === undefined) { try { telemetry = require('../telemetry'); } catch (_) { telemetry = null; } }
  const cfgDeps = { store: d.settingsStore, env: d.env };
  const limiter = d.limiter || createLimiter({ now: clock, random: rand });

  let _cfg = null;
  let _ports = d.ports || null;
  let _ctx = d.ctx || {};
  let _running = null;         // Promise of the current tick / runOnce / harness section
  let _ac = null;              // AbortController of the current tick
  let _schemaOk = null;        // null = not tried, true / false
  let _recovered = false;
  let _lastDetectAt = null;
  let _prevGens = null;
  const _cheap = { evaluatedOnce: false, prevGens: null, lastEvalAt: null };
  let _lastPushAt = 0;
  let _lastTick = null;
  let _degraded = null;
  const _pendingTrigger = new Map();
  const _pendingSlices = new Map();   // caseId -> changed slice names of the trigger that requeued it
  const _authEpisode = { midway: false, aperia: false };
  const _fuGates = new Map();   // unitId -> last follow-up evaluation summary (in memory, §B13)
  let _fuLastPass = null;

  function _loadCfg() { return configMod.loadAutopilotConfig(cfgDeps); }
  function _portsObj() {
    if (!_ports) _ports = require('./ports').create({ liveReads: () => !!(_cfg && _cfg.features && _cfg.features.liveReads === true) });
    return _ports;
  }

  // ── registration (R4) ───────────────────────────────────────────────────
  function spec(cfg) {
    return {
      name: WORKER, group: 'autopilot', label: 'Fleet Autopilot (shadow)', tick, intervalMs: cfg.intervalMs,
      initialDelayMs: 180000, timeoutMs: 600000, maxFailures: 3, cooldownMs: 1800000, backoff: true,
      dependsOn: ['cluster.production'], idempotent: true, stop: () => abortInFlight('shutdown'),
    };
  }
  function ensureRegistered(cfg) {
    const c = cfg || _loadCfg();
    if (!supervisor.isEnabled() || !c.enabled || c.runState === 'stopped') return false;
    try { supervisor.register(spec(c)); } catch (e) { if (!e || e.code !== 'WORKER_ACTIVE') throw e; }
    return true;
  }

  // ── abort (first reason wins) ───────────────────────────────────────────
  function abortInFlight(reason) {
    if (!_ac || _ac.signal.aborted) return false;
    _ac.abort(reason);
    return true;
  }

  /**
   * An in-flight section outside the tick pipeline (the harness, called under withMutex).
   * Its AbortController becomes _ac, so PAUSE / STOP / master OFF / shutdown abort it like a
   * tick. refreshConfig() re-reads settings.autopilot and updates the _cfg the ports liveReads
   * gate reads. end() clears _ac.
   */
  function beginExternalRun() {
    const ac = new AbortController();
    _ac = ac;
    return {
      signal: ac.signal,
      refreshConfig() { _cfg = _loadCfg(); return _cfg; },
      end() { if (_ac === ac) _ac = null; },
    };
  }

  function _ensureSchema() {
    if (_schemaOk === true && schema.isEnsured()) return true;
    let ok = false;
    try { ok = schema.ensureSchema() === true; } catch (_) { ok = false; }
    if (!ok && _schemaOk !== false) { try { log.error('storage unavailable'); } catch (_) {} }
    _schemaOk = ok;
    _degraded = ok ? null : 'storage_unavailable';
    return ok;
  }

  async function withMutex(fn) {
    if (_running) return { ok: false, code: 'BUSY' };
    let release;
    _running = new Promise((r) => { release = r; });
    try { return await fn(); } finally { const r = release; _running = null; r(); }
  }
  function isRunning() { return !!_running; }
  function whenIdle() { return _running || Promise.resolve(); }

  // ── cheap fingerprint per case (§B10.3) ─────────────────────────────────
  function _cheapFpOf(docs, ports, now) {
    return (c, row) => {
      const unit = c.unit_id;
      let dtna = null;
      try { dtna = ports.dtnaCasesForUnit(unit) || null; } catch (_) { dtna = null; }
      const ref = decisivRef(row || {});
      const dec = docs.decisivCaseCache && ref.estimateId ? docs.decisivCaseCache[ref.estimateId] || null : null;
      const pick = (doc, keyOf) => {
        if (!doc || typeof doc !== 'object') return null;
        const keys = unitIndex(doc, keyOf).get(unit) || [];
        return keys.length ? keys.map((k) => doc[k]) : null;
      };
      const csvRows = docs.longDwellCsv && typeof docs.longDwellCsv === 'object' ? (docs.longDwellCsv.rows || null) : null;
      let aperia = null;
      try {
        const a = ports.aperiaCachedIssues();
        if (a && Array.isArray(a.issues)) aperia = a.issues.filter((i) => i && normUnit(i.fleetVehicleId) === unit);
      } catch (_) { aperia = null; }
      let ri = null;
      try {
        const ev = ports.riEvents(row && row.equipmentId ? row.equipmentId : unit, now - 30 * 24 * HOUR);
        const list = Array.isArray(ev) ? ev : [];
        ri = { count: list.length, maxReportedAt: list.reduce((m, e) => (e && e.reported_at && String(e.reported_at) > m ? String(e.reported_at) : m), '') };
      } catch (_) { ri = null; }
      return cheapFp({
        row: row || {},
        slices: {
          dtna, decisiv: dec,
          email: pick(docs.emailEvidence, UNIT_KEY_OF.emailEvidence),
          fas: docs.fasCases && typeof docs.fasCases === 'object' ? docs.fasCases['unit-' + unit.toLowerCase()] || null : null,
          longDwell: pick(docs.longDwellStore, UNIT_KEY_OF.longDwellStore),
          longDwellCsv: pick(csvRows, UNIT_KEY_OF.longDwellCsvRows),
        },
        aperiaIssues: aperia,
        riSummary: ri,
      });
    };
  }

  // ── auth notification (§B10.6) ──────────────────────────────────────────
  function _authNotice(auth, now) {
    const sources = [
      { key: 'midway', active: auth.midway === 'WAITING_FOR_USER', label: 'Midway' },
      { key: 'aperia', active: !!(auth.aperia && auth.aperia.actionNeeded), label: 'Aperia' },
    ];
    for (const s of sources) {
      if (!s.active) { _authEpisode[s.key] = false; continue; }
      if (_authEpisode[s.key]) continue;
      _authEpisode[s.key] = true;
      const last = parseInt(cs.getMeta('last_auth_notice:' + s.key) || '0', 10) || 0;
      if (now - last < AUTH_NOTICE_SPACING_MS) continue;
      cs.setMeta('last_auth_notice:' + s.key, now);
      try {
        if (_ctx && typeof _ctx.pushBubbleNotification === 'function') {
          _ctx.pushBubbleNotification({
            title: 'Autopilot: sign-in needed',
            body: s.label + ' needs you to sign in (MFA). Autopilot keeps using cached data and resumes on its own.',
          });
        }
      } catch (_) { /* a notification failure is ignored */ }
    }
  }

  function _push(now, force) {
    if (!force && now - _lastPushAt < PUSH_THROTTLE_MS) return;
    _lastPushAt = now;
    try {
      if (_ctx && typeof _ctx.sendToWindow === 'function') _ctx.sendToWindow('autopilot:changed', { at: now, counts: cs.counts() });
    } catch (_) { /* push is best effort */ }
  }

  // ── off-site follow-up pass (§B12.3) ────────────────────────────────────
  // Writes only ap_followup / ap_fu_ledger / ap_fu_commitment / ap_meta fu_* rows; never an ap_case.
  // -> { changed }
  function _followUpPass(x) {
    const cfg = x.cfg || {};
    const fu = cfg.followUp || {};
    const now = x.now;
    if (fu.enabled === false) {
      if (cs.metaGet('fu_disabled_closed') != null) return { changed: false };
      return { changed: cs.closeAllOpenFollowUps('disabled', { now, markKey: 'fu_disabled_closed' }) > 0 };
    }
    if (cs.metaGet('fu_disabled_closed') != null) cs.metaSet('fu_disabled_closed', null);
    if (x.rows.length === 0 || (x.ff && x.ff.level === 'red')) {
      _fuLastPass = { at: now, skipped: 'FLEET_STALE' };
      try { log.debug('follow-up pass skipped: FLEET_STALE'); } catch (_) {}
      return { changed: false };
    }
    let changed = false;

    // step 0: eligible = every down unit with a valid row (any equipment class).
    const eligible = [];
    const upUnits = new Set();
    for (const [u, row] of x.rowsByUnit) {
      const eq = x.eqByUnit.get(u);
      if (eq && eq.cls === EQ.INVALID_ROW) continue;
      if (x.isDown(row)) eligible.push(u); else upUnits.add(u);
    }
    eligible.sort();
    const downEpisodes = new Map(eligible.map((u) => [u, _fuEpisodeKey(x.rowsByUnit.get(u))]));
    // Item 5 transition: open rows under a journey member's WR-based key are re-keyed, not closed.
    const legacyKeys = new Map(eligible.map((u) => [u, followUp.legacyKeysOf(x.rowsByUnit.get(u))]));
    if (cs.closeFollowUpsNotIn({ downEpisodes, upUnits, legacyKeys }, { now }) > 0) changed = true;
    const openCaseByUnit = new Map();
    for (const c of cs.listOpen()) openCaseByUnit.set(c.unit_id, c);
    const aiVendor = fu.scope === 'all' ? cs.openCasesWithVendorFollowUp() : new Set();
    const openByUnit = new Map();
    for (const r of cs.openFollowUpsAll()) (openByUnit.get(r.unit_id) || openByUnit.set(r.unit_id, []).get(r.unit_id)).push(r);
    const canon = x.docs.canonicalState && typeof x.docs.canonicalState === 'object' && x.docs.canonicalState.units
      && typeof x.docs.canonicalState.units === 'object' ? x.docs.canonicalState.units : {};
    const decisivCache = x.docs.decisivCaseCache && typeof x.docs.decisivCaseCache === 'object' ? x.docs.decisivCaseCache : {};
    const dtnaDoc = x.docs.dtnaCaseCache && typeof x.docs.dtnaCaseCache === 'object' ? x.docs.dtnaCaseCache : null;
    const dtnaCases = dtnaDoc && dtnaDoc.cases && typeof dtnaDoc.cases === 'object' ? dtnaDoc.cases : {};
    const modeOf = (action) => {
      const a = fu.actions && fu.actions[action];
      const m = a && a.mode ? a.mode : 'off';
      if (m === 'off') return 'off';
      return fu.shadow === true ? 'shadow' : m;
    };
    const inHours = _fuInHours(fu.businessHours, now);
    const expiryMs = (Number.isFinite(fu.pendingExpiryHours) ? fu.pendingExpiryHours : 72) * HOUR;
    const gapMs = (Number.isFinite(fu.restageGapHours) ? fu.restageGapHours : 24) * HOUR;

    let evaluated = 0;
    for (const u of eligible) {
      if (x.signal && x.signal.aborted) break;
      const row = x.rowsByUnit.get(u);
      const episodeKey = downEpisodes.get(u);
      const c = openCaseByUnit.get(u) || null;
      let ev;
      let hveGate = null;
      try {
        // step 2: thread ledger rows and parser commitments before evaluate.
        const ep = followUp.episodeOf(row);
        // The unit's owned DTNA case entry (only when the row has no Decisiv reply ref).
        const dtnaRef = followUp.replyRefOf(row) ? null : followUp.dtnaRefOf(row);
        const dtnaEntry = dtnaRef && dtnaCases[dtnaRef.caseId] && typeof dtnaCases[dtnaRef.caseId] === 'object' ? dtnaCases[dtnaRef.caseId] : null;
        let partsEtas = [];
        if (ep.startMs != null) {
          const episode = { startMs: ep.startMs };
          const thread = fuLedger.threadLedgerRows(row, { unit: u, episodeKey, episode, now, dtnaCase: dtnaEntry });
          if (thread.length) cs.upsertLedger(thread, { now });
          const from = ep.startMs - 3 * 24 * HOUR;
          const msgs = fuLedger.parseNotes(row)
            .filter((n) => (n.side === 'dealer' || n.side === 'oem') && n.episode !== 'prior' && n.at >= from && n.at <= now + 24 * HOUR)
            .map((n) => ({ at: n.at, side: n.side, source: 'decisiv', text: n.text }))
            .concat(fuLedger.relayMessages(row, { now, episode }).filter((m) => m.side === 'vendor')
              .map((m) => ({ at: m.at, side: 'vendor', source: 'relay', text: m.text })))
            .concat(fuLedger.dtnaMessages(dtnaEntry, { now, episode }).filter((m) => m.side === 'dealer' || m.side === 'oem')
              .map((m) => ({ at: m.at, side: m.side, source: 'dtna', text: m.text })));
          const pc = fuCommitments.parseCommitments(msgs, { unit: u, businessDays: fu.businessDays !== false });
          partsEtas = pc.partsEtas;
          const crow = pc.commitments.map((m) => Object.assign({}, m, { unitId: u, episodeKey }))
            .concat(pc.pendingAi.map((p) => Object.assign({}, p, { unitId: u, episodeKey, dueAt: null, kind: null, via: 'pending_ai' })));
          if (crow.length) cs.upsertCommitment(crow, { now });
        }
        // step 3
        const ref = followUp.replyRefOf(row);
        const caseReasons = c ? (Array.isArray(c.reasons) ? c.reasons.slice() : []).concat(c.repair_phase ? [{ repair_phase: c.repair_phase }] : []) : [];
        // Ledger rows and commitments written under the journey members' WR-based keys still count.
        const keys = [episodeKey].concat(legacyKeys.get(u) || []);
        const ledger = cs.ledgerFor(u, keys);
        ev = followUp.evaluate({
          row, canonicalUnit: canon[u] || canon[row.equipmentId] || null, decisivCase: ref ? decisivCache[ref.estimateId] || null : null,
          dtnaCase: dtnaEntry, ledger, commitments: cs.commitmentsFor(u, keys), partsEtas, caseReasons, aiVendorFollowUp: aiVendor.has(u), now, cfg,
        });
        // MCS High Value Estimate escalation: a pure evaluator; its first-seen clock lives in ap_meta (fu_hve:*).
        // A throw leaves hve null (open HVE rows stay as they are) and never skips the off-site items.
        let hve = null;
        try {
          const firstSeen = {};
          for (const id of HVE.candidateWrIds(row)) {
            const v = cs.metaGet(HVE.hveMetaKey(u, id));
            if (v != null) firstSeen[id] = v;
          }
          hve = HVE.evaluateHve({
            row, canonicalUnit: canon[u] || canon[row.equipmentId] || null, decisivCase: ref ? decisivCache[ref.estimateId] || null : null,
            episodeKey, firstSeen, now,
          });
          if (modeOf(HVE.ACTION) !== 'off') {
            for (const w of hve.seenWanted) cs.metaSet(HVE.hveMetaKey(u, w.wrId), HVE.formatFirstSeen(w.ms, w.sig === 'na' ? null : Number(w.sig)));
            for (const id of Object.keys(firstSeen)) if (!hve.pendingWrIds.includes(id)) cs.metaSet(HVE.hveMetaKey(u, id), null);
          }
        } catch (e) {
          hve = null;
          try { log.warn('hve evaluation failed: ' + ((e && e.code) || 'INTERNAL')); } catch (_) {}
        }
        hveGate = hve ? { gate: hve.gate, dueAt: hve.dueAt } : null;
        // step 4: close open rows that no longer apply.
        const items = (Array.isArray(ev.items) ? ev.items : []).concat(hve && hve.item ? [hve.item] : []);
        // Item 5: a question already staged (or DM'd) under an earlier fingerprint of this journey keeps that row.
        // Any other card keeps the row it had under a pre-journey key (legacyFingerprints), so the key switch
        // does not close and re-stage it.
        for (const it of items) {
          if (cs.followUpByFp(u, it.fingerprint)) continue;
          if (it.action === 'dealerQuestion' || it.action === 'decisionNeeded') {
            const prev = cs.followUpByNote(u, it.action, it.noteAt, it.noteSha, keys);
            if (prev && prev.fingerprint) it.fingerprint = prev.fingerprint;
            continue;
          }
          const lf = (Array.isArray(it.legacyFingerprints) ? it.legacyFingerprints : []).find((f) => cs.followUpByFp(u, f));
          if (lf) it.fingerprint = lf;
        }
        const byAction = new Map(items.map((it) => [it.action, it]));
        let oursD = null;
        let oursR = null;
        for (const l of ledger) {
          // The DTNA thread refreshes only on a pull, so a sent write_gate row on channel dtna also counts as ours.
          if (l.channel === 'dtna' && l.source === 'write_gate' && l.status === 'sent') { oursD = Math.max(oursD || 0, l.at); continue; }
          if (l.source !== 'thread') continue;
          if (l.channel === 'decisiv' || l.channel === 'dtna') oursD = Math.max(oursD || 0, l.at);
          else if (l.channel === 'relay') oursR = Math.max(oursR || 0, l.at);
        }
        const lastOffsiteAt = ev.resolver && Number.isFinite(ev.resolver.lastOffsiteAt) ? ev.resolver.lastOffsiteAt : null;
        const toClose = [];
        for (const r of openByUnit.get(u) || []) {
          if (r.episode_key !== episodeKey) continue;
          const oursAt = _fuOursAt(r, oursD, oursR);
          const it = byAction.get(r.action);
          let close = null;
          if (r.action === HVE.ACTION) {
            // On no channel, so no "our note" close. A failed evaluation (hve null) keeps the row.
            if (!hve) close = null;
            else if (!it && hve.gate === 'ALREADY_ESCALATED') close = ['sent_seen', 'escalation_on_wr'];
            else if (now - r.staged_at > expiryMs) close = ['expired', 'pending_expiry'];
            else if (!it) close = ['closed', hve.gate || 'NOTHING_DUE'];
            else if (it.fingerprint !== r.fingerprint) close = ['closed', 'changed'];
          } else if (oursAt != null && oursAt > r.staged_at) close = ['sent_seen', 'our_note'];
          else if (FU_SUPERSEDE_ACTIONS.has(r.action) && lastOffsiteAt != null && lastOffsiteAt > r.staged_at) close = ['superseded', 'offsite_update'];
          else if (now - r.staged_at > expiryMs) close = ['expired', 'pending_expiry'];
          else if (!it) close = ['closed', ev.gate || 'NOTHING_DUE'];
          else if (it.fingerprint !== r.fingerprint) close = ['closed', r.action === 'dealerQuestion' ? 'superseded_by_newer_question' : 'changed'];
          if (close) toClose.push({ id: r.followup_id, status: close[0], reason: close[1] });
        }
        if (toClose.length && cs.closeFollowUps(toClose, { now }) > 0) changed = true;
        // steps 5-6: upsert every item by its action mode.
        for (const it of items) {
          const mode = modeOf(it.action);
          if (mode === 'off') continue;
          if (!inHours && mode !== 'shadow' && FU_HOURS_GATED.has(it.action)) {
            const ex = cs.followUpByFp(u, it.fingerprint);
            if (!ex || !cs.FU_OPEN.includes(ex.status)) continue;
          }
          const spec = Object.assign({}, it, { episodeKey, gate: it.gate || ev.gate || null });
          delete spec.legacyFingerprints;
          const r = cs.upsertFollowUp(spec, {
            unitId: u, caseId: c ? c.case_id : null, mode, now, restageGapMs: gapMs,
            // A dismissed HVE card holds until a newer estimate submission, not until newer off-site evidence.
            newEvidenceAt: it.action === HVE.ACTION ? it.facts.anchorAt : ev.newEvidenceAt,
            resolver: { lastOffsiteAt, lastRelayClaimAt: ev.resolver ? ev.resolver.lastRelayClaimAt : null, norm: it.norm || null },
          });
          if (r.created || r.reopened || r.statusChanged) changed = true;
        }
      } catch (e) {
        try { log.warn('follow-up eval failed: ' + ((e && e.code) || 'INTERNAL')); } catch (_) {}
        evaluated++;
        continue;
      }
      // step 7
      _fuGates.set(u, {
        decision: ev.decision, gate: ev.gate, gateDetail: ev.gateDetail, relayGate: ev.relayGate, watch: ev.watch,
        at: now, episodeKey: ev.episodeKey, caseId: c ? c.case_id : null, summary: ev.summary || null, hve: hveGate,
      });
      evaluated++;
    }
    for (const u of upUnits) _fuGates.delete(u);
    let pendingNoCase = 0;
    try { pendingNoCase = cs.pendingNoCaseUnits({ limit: 500 }).length; } catch (_) { pendingNoCase = 0; }
    _fuLastPass = { at: now, skipped: null, downEvaluated: evaluated, pendingNoCase };
    return { changed };
  }

  function _fuDocs(ports) {
    const docs = {};
    for (const k of FU_DOC_KEYS) { try { docs[k] = ports.readStore(k); } catch (_) { docs[k] = null; } }
    return docs;
  }

  /**
   * followUpPassOnce({ now, signal }) (MF-10) -> { ok, changed, lastPass } | { ok:false, code }
   * Loads the docs through ports.readStore and runs only the follow-up pass: no detection,
   * investigation, live port call or AI.
   */
  function followUpPassOnce(opts) {
    const o = opts || {};
    const cfg = _loadCfg();
    _cfg = cfg;
    if (!_ensureSchema()) return { ok: false, code: 'STORAGE_UNAVAILABLE' };
    const ports = _portsObj();
    const now = Number.isFinite(o.now) ? o.now : clock();
    try {
      const docs = _fuDocs(ports);
      const fleet = docs.fleetData && typeof docs.fleetData === 'object' ? docs.fleetData : {};
      const rows = Array.isArray(fleet.rows) ? fleet.rows : [];
      const rowsByUnit = new Map();
      for (const r of rows) if (r && typeof r.equipmentId === 'string' && normUnit(r.equipmentId)) rowsByUnit.set(normUnit(r.equipmentId), r);
      const eqByUnit = new Map();
      for (const [u, r] of rowsByUnit) eqByUnit.set(u, classifyEquipment(r));
      const isDown = (r) => { try { return !!ports.isDown(r); } catch (_) { return false; } };
      const ff = ports.fleetFreshness(now);
      const r = _followUpPass({ cfg, docs, rows, rowsByUnit, isDown, eqByUnit, ff, now, signal: o.signal });
      if (r.changed) _push(clock(), false);
      return { ok: true, changed: r.changed, lastPass: _fuLastPass };
    } catch (e) {
      try { log.warn('follow-up pass failed: ' + ((e && e.code) || 'INTERNAL')); } catch (_) {}
      return { ok: false, code: (e && e.code) || 'INTERNAL' };
    }
  }

  function followUpGateFor(unitId) { return _fuGates.get(normUnit(unitId)) || null; }
  function followUpLastPass() { return _fuLastPass; }
  /** followUpGatesAll() -> [{ unit, ...gate entry }] of every unit the last pass evaluated (Part C board). */
  function followUpGatesAll() { return [..._fuGates].map(([unit, g]) => Object.assign({ unit }, g)); }

  // ── the tick pipeline ───────────────────────────────────────────────────
  async function _pipeline(sctx, opts) {
    const o = opts || {};
    const t0 = clock();
    const cpu0 = process.cpuUsage();
    const cfg = _loadCfg();
    _cfg = cfg;
    if (!cfg.enabled) return { skipped: 'disabled' };
    if (cfg.runState !== 'running') return { skipped: 'paused' };
    if (!_ensureSchema()) return { degraded: 'storage_unavailable' };
    const ports = _portsObj();

    const ac = new AbortController();
    _ac = ac;
    const sig = sctx && sctx.signal;
    const onShutdown = () => abortInFlight('shutdown');
    if (sig) { if (sig.aborted) abortInFlight('shutdown'); else sig.addEventListener('abort', onShutdown, { once: true }); }
    const budget = setTimeout(() => abortInFlight('budget'), TICK_BUDGET_MS);
    if (budget.unref) budget.unref();
    let changed = false;
    const out = { ok: true, investigated: [], detected: 0, triggers: 0, swept: null };
    try {
      // step 3: boot recovery once per process.
      if (!_recovered) {
        const r = cs.recoverAbandoned({ owner, now: clock(), rand });
        _recovered = true;
        for (const id of r.requeued) _pendingTrigger.set(id, 'recovered');
        if (r.requeued.length || r.failed.length) changed = true;
        out.recovered = r;
      }
      limiter.beginTick();

      const docs = {};
      for (const k of ['fleetData', 'canonicalState', 'longDwellStore', 'longDwellCsv', 'relayReconcileConfig', 'decisivCaseCache', 'dtnaCaseCache', 'emailEvidence', 'fasCases']) {
        try { docs[k] = ports.readStore(k); } catch (_) { docs[k] = null; }
      }
      const fleet = docs.fleetData && typeof docs.fleetData === 'object' ? docs.fleetData : {};
      const rows = Array.isArray(fleet.rows) ? fleet.rows : [];
      const rowsByUnit = new Map();
      for (const r of rows) if (r && typeof r.equipmentId === 'string' && normUnit(r.equipmentId)) rowsByUnit.set(normUnit(r.equipmentId), r);
      const now0 = clock();
      const ff = ports.fleetFreshness(now0);
      const buildAtMs = ff && Number.isFinite(ff.lastOkAt) ? ff.lastOkAt : null;
      const isDown = (r) => { try { return !!ports.isDown(r); } catch (_) { return false; } };
      const staleDays = _staleDays(docs.relayReconcileConfig);

      // step 4: resolution sweep (cache only).
      const sw = cs.sweepResolution({ rowsByUnit, fleetMeta: { source: fleet.source, syncedAt: fleet.syncedAt, buildAtMs, isDown }, now: now0 });
      out.swept = { resolved: sw.resolved.length, review: sw.review.length, missing: sw.missing.length };
      if (sw.resolved.length || sw.review.length || sw.updated) changed = true;

      // step 5: detection when due.
      const gens = {};
      for (const k of WATCHED_KEYS) { try { gens[k] = ports.generation(k); } catch (_) { gens[k] = null; } }
      const fpNow = configMod.cfgFp(cfg);
      const genChanged = !_prevGens || DETECT_KEYS.some((k) => gens[k] !== _prevGens[k]);
      const due = o.forceDetect || _lastDetectAt == null || genChanged || fpNow !== cs.getMeta('last_detect_cfg_fp')
        || now0 - _lastDetectAt >= OPERATIONAL_CADENCE.detectEveryMs;
      const scope = buildScope(cfg);
      const qc = cfg.queue || {};
      const aging = { boost: qc.agingBoostPerHour, cap: qc.agingBoostCap };
      // Equipment class per unit (§4.1): the detection pass and the equipment sweep use it.
      const eqByUnit = new Map();
      for (const [u, r] of rowsByUnit) eqByUnit.set(u, classifyEquipment(r));
      if (due) {
        const tDetect = clock();
        const csvRows = docs.longDwellCsv && typeof docs.longDwellCsv === 'object' ? (docs.longDwellCsv.rows || {}) : {};
        const eligibleRows = rows.filter((r) => classifyEquipment(r).cls === EQ.POWER_ELIGIBLE);
        const safetyOf = (row) => {
          if (!row || !isDown(row)) return false;
          if (SAFETY_LIFECYCLE_REASONS.has(String(row.lifecycleReason || '').trim())) return true;
          try { const dc = ports.downCause(row); return !!(dc && dc.cause === 'accident'); } catch (_) { return false; }
        };
        const cands = detect(eligibleRows, {
          scope, oosDays: cfg.oosDays, features: cfg.features, staleDays, now: now0, buildAtMs, syncedAt: fleet.syncedAt, isDown,
          canonical: (r) => { try { return ports.canonical(r); } catch (_) { return null; } },
          longDwell: { store: docs.longDwellStore || {}, csvRows },
          cacheIndex: {
            dtna: (u) => { try { return ports.dtnaCasesForUnit(u) || []; } catch (_) { return []; } },
            decisiv: docs.decisivCaseCache && typeof docs.decisivCaseCache === 'object' ? docs.decisivCaseCache : null,
          },
          riRepeat: (eq) => { try { return ports.riRepeat(eq); } catch (_) { return []; } },
        });
        // Admission bound (§8.4): only new cases consume room; updates, rolls and requeues never do.
        let room = (Number.isFinite(qc.maxQueued) ? qc.maxQueued : Infinity) - cs.queuedCount();
        let held = 0;
        for (const c of cands) {
          if (ac.signal.aborted) break;
          const row = rowsByUnit.get(c.unitId) || {};
          const safety = safetyOf(rowsByUnit.get(c.unitId));
          const reasons = safety && !_hasCode(c.reasons, 'SAFETY_CRITICAL')
            ? (Array.isArray(c.reasons) ? c.reasons : []).concat([{ code: 'SAFETY_CRITICAL', fields: ['lifecycleReason'] }]) : c.reasons;
          const eq = eqByUnit.get(c.unitId);
          const dealerCases = [];
          try {
            for (const e of ports.dtnaCasesForUnit(c.unitId) || []) {
              const id = e && (e.caseId || e.caseNumber);
              if (id) dealerCases.push({ id: String(id), kind: 'dtna' });
            }
          } catch (_) { /* no DTNA refs */ }
          const est = decisivRef(row).estimateId;
          if (est) dealerCases.push({ id: String(est), kind: 'decisiv' });
          const cand = Object.assign({}, c, {
            reasons,
            woIds: woSetOf(row),
            equipmentClass: eq ? eq.equipmentClass : null,
            operator: normUnit(row.operator).slice(0, 40) || null,
            owner: row.owner == null ? null : String(row.owner).trim() || null,
            vendor: vendorOf(row) || null,
            dealerCases,
            safety,
            priority: scoreV2({ reasons, safety, daysDown: c.daysDown, neverInvestigated: true }),
          });
          try {
            const r = cs.upsertDetected(cand, { now: now0, hold: c.openedBy != null && room <= 0 });
            if (r.created) {
              out.detected++; changed = true; _pendingTrigger.set(r.caseId, 'new');
              if (r.state === S.QUEUED) room--; else held++;
            }
            if (r.rolled) { _pendingTrigger.set(r.caseId, 'new_episode'); changed = true; }
          } catch (e) { try { log.error('detection upsert failed: ' + (e && e.code)); } catch (_) {} }
        }
        // Coverage pass (§4.3): every fleet row accounted for, stored in one transaction.
        try {
          const openByUnit = new Map();
          for (const oc of cs.listOpen()) openByUnit.set(oc.unit_id, oc.case_id);
          const built = coverageMod.buildPass({
            rows, scope, features: cfg.features, oosDays: cfg.oosDays, isDown,
            detectCands: new Map(cands.map((c) => [c.unitId, c])), openCasesByUnit: openByUnit,
            authorizedTokens: cfg.authorizedTokens, now: now0, buildAtMs, opened: out.detected, held, ms: clock() - tDetect,
          });
          cs.applyPass(built.pass, built.units, { now: now0 });
          out.coverage = { reconcileOk: built.pass.reconcile_ok === 1, held };
        } catch (e) { try { log.error('coverage pass failed: ' + ((e && e.code) || 'INTERNAL')); } catch (_) {} }
        cs.setMeta('last_detect_cfg_fp', fpNow);
        _lastDetectAt = now0;
      }
      _prevGens = gens;

      // Off-site follow-up pass (§B12.3): every running tick, outside the detection block; own try.
      try {
        if (_followUpPass({ cfg, docs, rows, rowsByUnit, isDown, eqByUnit, ff, now: now0, signal: ac.signal }).changed) changed = true;
      } catch (e) { try { log.warn('follow-up pass failed: ' + ((e && e.code) || 'INTERNAL')); } catch (_) {} }

      // Scope + feature sweep (every running tick, R8).
      const open = cs.listOpen();
      const toPauseScope = [];
      const toPauseFeature = [];
      const backInScope = [];
      const featureOn = [];
      const toPauseNotPower = [];
      const toPauseTypeUnverified = [];
      const backEligible = [];
      for (const c of open) {
        const row = rowsByUnit.get(c.unit_id);
        // Equipment sweep (§4.4 step 5). A unit missing from fleetData is left to missing_syncs.
        const eq = row ? eqByUnit.get(c.unit_id) : null;
        const eligible = !eq || eq.cls === EQ.POWER_ELIGIBLE;
        if (c.state === S.PAUSED) {
          if (EQUIPMENT_PAUSES.has(c.pause_reason)) { if (row && eligible) backEligible.push(c.case_id); continue; }
          if (c.pause_reason === 'out_of_scope' && row && inScopeExisting(row, scope)) backInScope.push(c.case_id);
          else if (c.pause_reason === 'feature_off' && openingRulesApply(c.reasons, cfg.features)) featureOn.push(c.case_id);
          continue;
        }
        if (c.state === S.INVESTIGATING || c.state === S.ANALYZING) continue;
        if (!eligible) (EXCLUDED_CLASSES.includes(eq.cls) ? toPauseNotPower : toPauseTypeUnverified).push(c.case_id);
        else if (row && !inScopeExisting(row, scope)) toPauseScope.push(c.case_id);
        else if (!openingRulesApply(c.reasons, cfg.features)) toPauseFeature.push(c.case_id);
      }
      if (toPauseNotPower.length && cs.pauseCases(toPauseNotPower, 'not_power_unit', { now: now0 }).length) changed = true;
      if (toPauseTypeUnverified.length && cs.pauseCases(toPauseTypeUnverified, 'type_unverified', { now: now0 }).length) changed = true;
      if (toPauseScope.length && cs.pauseCases(toPauseScope, 'out_of_scope', { now: now0 }).length) changed = true;
      if (toPauseFeature.length && cs.pauseCases(toPauseFeature, 'feature_off', { now: now0 }).length) changed = true;
      if (backEligible.length) for (const id of cs.requeueCases({ caseIds: backEligible, trigger: 'eligible', now: now0 })) { _pendingTrigger.set(id, 'eligible'); changed = true; }
      if (backInScope.length) for (const id of cs.requeueCases({ caseIds: backInScope, trigger: 'in_scope', now: now0 })) { _pendingTrigger.set(id, 'scheduled'); changed = true; }
      if (featureOn.length) for (const id of cs.requeueCases({ caseIds: featureOn, trigger: 'feature_on', now: now0 })) { _pendingTrigger.set(id, 'feature_on'); changed = true; }

      // Overflow promotion (§8.4): held DETECTED cases fill the room left under maxQueued.
      const nPromote = promotionCount(qc.maxQueued, cs.queuedCount());
      if (nPromote > 0 && cs.promoteDetected(nPromote, Object.assign({ now: now0 }, aging)).length) changed = true;

      // step 6: triggers.
      let auth = {};
      try { auth = ports.authState() || {}; } catch (_) { auth = {}; }
      _authNotice(auth, now0);
      const cheapOf = _cheapFpOf(docs, ports, now0);
      const cur = cs.listOpen();
      // Slice fingerprints (§9.1) replace the V1 cheap fp for trigger decisions. A case with no
      // stored baseline (a V1 case after the upgrade) gets one written and fires nothing (AC-24).
      const sliceFps = new Map();
      if (shouldEvalCheapFp({ evaluatedOnce: _cheap.evaluatedOnce, gens, prevGens: _cheap.prevGens, lastEvalAt: _cheap.lastEvalAt, now: now0 })) {
        let aperiaOnce;   // the Aperia cache, read at most once per pass and only for a tire-relevant unit
        const aperiaFor = (row) => {
          if (!tireRelevant(row)) return null;
          if (aperiaOnce === undefined) {
            try { aperiaOnce = ports.aperiaCachedIssues(); } catch (_) { aperiaOnce = null; }
            if (aperiaOnce === undefined) aperiaOnce = null;
          }
          return aperiaOnce;
        };
        for (const c of cur) {
          if (!CHEAP_FP_STATES.has(c.state)) continue;
          const row = rowsByUnit.get(c.unit_id);
          if (!row) continue;
          let fps;
          try { fps = slices.forCase({ row, unit: c.unit_id, docs, ports, now: now0, aperiaIssues: aperiaFor(row) }); } catch (_) { continue; }
          if (c.slice_fps == null) {
            try { cs.setSliceBaseline(c.case_id, fps, { now: now0 }); } catch (_) {}
            continue;
          }
          sliceFps.set(c.case_id, fps);
        }
        _cheap.evaluatedOnce = true;
        _cheap.prevGens = gens;
        _cheap.lastEvalAt = now0;
      }
      let dtnaSt;
      const sourceUsable = (source, k) => {
        switch (source) {
          case 'aap_live': return auth.midway === 'HEALTHY' && auth.aapWarm === true;
          case 'decisiv': {
            const ref = decisivRef(rowsByUnit.get(k && k.unit_id) || {});
            if (!ref.srUrl) return false;
            try { return ports.decisivIsWarm(ref.srUrl) === true; } catch (_) { return false; }
          }
          case 'dtna': {
            if (dtnaSt === undefined) { try { dtnaSt = ports.dtnaStatus() || {}; } catch (_) { dtnaSt = {}; } }
            return DTNA_USABLE.has(dtnaSt.state) && dtnaSt.actionNeeded !== true;
          }
          case 'aperia_cache': return !(auth.aperia && auth.aperia.actionNeeded);
          default: return false;
        }
      };
      const capNow = _aiCap(cfg);
      const aiCapLeft = Math.max(0, capNow - (parseInt(cs.getMeta('ai_calls:' + localDate(now0)) || '0', 10) || 0));
      const runs = new Map();
      for (const c of cur) runs.set(c.case_id, cs.runsSince(c.case_id, now0 - 24 * HOUR));
      const trig = dueTriggers(cur, now0, { sliceFps, sourceUsable, aiCapLeft, authState: auth, runs, etaFired: cs.etaDueFired(now0 - 7 * 24 * HOUR) });
      for (const t of trig) {
        const reason = t.trigger === 'eta_due' ? 'eta_due:' + t.date : t.trigger;
        if (cs.requeueCases({ caseIds: [t.caseId], trigger: reason, now: now0 }).length) {
          _pendingTrigger.set(t.caseId, t.trigger);
          if (Array.isArray(t.changedSlices)) _pendingSlices.set(t.caseId, t.changedSlices);
          out.triggers++;
          changed = true;
        }
      }

      // step 7: the worker pool (§8.2): up to maxStartsPerTick starts, at most maxConcurrent at once,
      // no start unless the remaining tick time covers the case's tier budget (the case stays QUEUED).
      const picked = cs.pickQueued(qc.maxStartsPerTick || cfg.maxCasesPerTick, clock(), aging);
      const deadline = t0 + TICK_BUDGET_MS;
      const running = new Set();
      const startRun = (c) => {
        const trigger = o.trigger || _pendingTrigger.get(c.case_id) || (c.last_checked_at == null ? 'new' : 'retry');
        const changedSlices = _pendingSlices.get(c.case_id);
        _pendingTrigger.delete(c.case_id);
        _pendingSlices.delete(c.case_id);
        const runDeps = {
          ports, limiter, cfg, signal: ac.signal, trigger, owner, now: clock, rand, caseStore: cs, jobs,
          reason: d.reason, fleet: { doc: fleet, ff }, docs, staleDays, cheapFpOf: cheapOf,
        };
        if (changedSlices) runDeps.changedSlices = changedSlices;
        const exec = () => runInvestigation(c.case_id, runDeps);
        const p = Promise.resolve()
          .then(() => (telemetry && typeof telemetry.track === 'function' ? telemetry.track('autopilot.run', exec) : exec()))
          .catch((e) => {
            const r = { ok: false, caseId: c.case_id, code: (e && e.code) || 'INTERNAL' };
            try { log.warn(c.unit_id + ' investigation threw: ' + r.code); } catch (_) {}
            return r;
          })
          .then((r) => { out.investigated.push(r); changed = true; running.delete(p); });
        running.add(p);
      };
      // A case starts only when the remaining tick time covers its tier's maxElapsedMs (user decision,
      // replaces the fixed LIMITS.minStartRemainingMs): a run that cannot finish would waste an AI call.
      // A case that does not fit stays QUEUED for the next tick; a smaller-tier case may still start.
      const tiers = cfg.complexityTiers || {};
      const minNeed = Math.min(runBudgetMs({ complexity: 'simple' }, tiers), runBudgetMs({ complexity: 'standard' }, tiers), runBudgetMs({ complexity: 'complex' }, tiers));
      for (const c of picked) {
        if (ac.signal.aborted) break;
        if (deadline - clock() < minNeed) break;
        const need = runBudgetMs(c, tiers);
        const ask = () => nextStart({ running: running.size, maxConcurrent: qc.maxConcurrent, remainingMs: deadline - clock(), minStartRemainingMs: need });
        let act = ask();
        while (act === 'wait') {
          await Promise.race(running);
          act = ask();
        }
        if (ac.signal.aborted) break;
        if (act === 'stop') continue;
        startRun(c);
      }
      await Promise.all(running);

      // step 8: prune at most every 6 h.
      try { cs.prune({ now: clock(), localHistory: cfg.features.localHistory !== false, followUpPruneDays: cfg.followUp ? cfg.followUp.pruneDays : undefined }); } catch (_) {}
      return out;
    } finally {
      clearTimeout(budget);
      if (sig) { try { sig.removeEventListener('abort', onShutdown); } catch (_) {} }
      if (_ac === ac) _ac = null;
      const cpu = process.cpuUsage(cpu0);
      _lastTick = { at: t0, ms: clock() - t0, cpuMs: Math.round((cpu.user + cpu.system) / 1000), outcome: ac.signal.aborted ? 'aborted:' + ac.signal.reason : 'ok' };
      out.cpuMs = _lastTick.cpuMs;
      if (changed) _push(clock(), false);
    }
  }

  function _tracked(fn) {
    if (telemetry && typeof telemetry.track === 'function') return telemetry.track('autopilot.tick', fn);
    return fn();
  }

  async function tick(sctx) {
    if (_running) return { skipped: 'busy' };
    const r = await withMutex(() => _tracked(() => _pipeline(sctx, {})));
    return r;
  }

  async function runOnce(opts) {
    return withMutex(() => _tracked(() => _pipeline(null, opts || {})));
  }

  function _scheduleRunOnce() {
    defer(() => {
      const cfg = _loadCfg();
      if (!cfg.enabled || !supervisor.isEnabled() || cfg.runState !== 'running' || _running) return;
      runOnce({ forceDetect: true }).catch(() => {});
    });
  }

  // ── controls (§B10.5) ───────────────────────────────────────────────────
  async function control(action) {
    const cfg = _loadCfg();
    const save = (patch) => configMod.saveAutopilotPatch(patch, cfgDeps);
    switch (action) {
      case 'pause': {
        const r = save({ runState: 'paused' });
        if (!r.ok) return { ok: false, code: r.code || 'SETTINGS_WRITE_FAILED' };
        abortInFlight('master_pause');
        _event('pause');
        return { ok: true, runState: 'paused' };
      }
      case 'resume': {
        if (!cfg.enabled) return { ok: false, code: 'DISABLED' };
        const r = save({ runState: 'running' });
        if (!r.ok) return { ok: false, code: r.code || 'SETTINGS_WRITE_FAILED' };
        if (!supervisor.isEnabled()) return { ok: true, runState: 'running', worker: 'supervisor_disabled' };
        if (_ensureSchema()) {
          for (const id of cs.requeueCases({ pauseReasons: ['master_pause', 'master_stop'], trigger: 'resume', actor: 'user', now: clock() })) _pendingTrigger.set(id, 'manual');
          _event('resume');
        }
        ensureRegistered(r.config);
        _scheduleRunOnce();
        return { ok: true, runState: 'running' };
      }
      case 'stop': {
        const r = save({ runState: 'stopped' });
        if (!r.ok) return { ok: false, code: r.code || 'SETTINGS_WRITE_FAILED' };
        abortInFlight('master_stop');
        try { supervisor.stop(WORKER); } catch (_) {}
        _event('stop');
        return { ok: true, runState: 'stopped' };
      }
      case 'run-now': {
        if (!cfg.enabled) return { ok: false, code: 'DISABLED' };
        if (!supervisor.isEnabled()) return { ok: false, code: 'SUPERVISOR_DISABLED' };
        if (cfg.runState !== 'running') return { ok: false, code: 'NOT_RUNNING' };
        if (_running) return { ok: false, code: 'BUSY' };
        const p = runOnce({ trigger: undefined });
        p.catch(() => {});
        return { ok: true, runState: 'running', started: true };
      }
      case 'enable-supervisor': {
        const r = configMod.enableSupervisorSetting(cfgDeps);
        if (r.ok && schema.isEnsured()) _event('enable_supervisor');
        if (!r.ok) { try { log.warn('enable-supervisor settings write failed'); } catch (_) {} }
        return r;
      }
      default:
        return { ok: false, code: 'INVALID_INPUT', field: 'action' };
    }
  }

  function _event(code) {
    if (!schema.isEnsured()) return;
    try { cs.appendEvent({ caseId: null, at: clock(), kind: 'control', actor: 'user', reason: code }); } catch (_) {}
  }

  /** R4: master OFF / ON and intervalMs handling after a successful set-config. */
  function onConfigChanged(prev, next) {
    const p = prev || {};
    const n = next || {};
    if (p.enabled && !n.enabled) {
      abortInFlight('master_stop');
      try { supervisor.stop(WORKER); } catch (_) {}
      return 'master_off';
    }
    if (!p.enabled && n.enabled) {
      ensureRegistered(n);
      if (n.runState === 'running' && supervisor.isEnabled() && _ensureSchema()) {
        for (const id of cs.requeueCases({ pauseReasons: ['master_stop'], trigger: 'master_on', actor: 'user', now: clock() })) _pendingTrigger.set(id, 'manual');
      }
      return 'master_on';
    }
    if (n.enabled && p.intervalMs !== n.intervalMs) {
      abortInFlight('reconfigure');
      try { supervisor.stop(WORKER); } catch (_) {}
      ensureRegistered(n);
      return 'reconfigured';
    }
    return null;
  }

  function setPendingTrigger(caseId, trigger) { _pendingTrigger.set(caseId, trigger); }
  function setCtx(ctx) { _ctx = ctx || {}; }

  function status() {
    return { lastTick: _lastTick, degraded: _degraded, running: !!_running, limiter: limiter.snapshot(), owner };
  }

  return {
    ensureRegistered, spec, tick, runOnce, withMutex, isRunning, whenIdle, abortInFlight, beginExternalRun, control,
    onConfigChanged, scheduleRunOnce: _scheduleRunOnce, setPendingTrigger, setCtx, status,
    ensureSchema: _ensureSchema, ports: _portsObj, limiter, owner, runInvestigation,
    followUpPassOnce, followUpGateFor, followUpLastPass, followUpGatesAll,
  };
}

module.exports = { createController, WORKER, TICK_BUDGET_MS };
