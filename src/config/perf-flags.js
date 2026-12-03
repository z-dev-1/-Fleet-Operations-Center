'use strict';
/**
 * config/perf-flags.js — Phase 2a/2b performance + telemetry flags.
 *
 * Settings live as nested objects in settings.json (settings:save only accepts
 * flat top-level keys, so dotted names map to nested objects):
 *
 *   settings.telemetry.enabled            default ON  (only `false` disables)
 *   settings.perf.trayAnimateOnlyWhenBusy default OFF (only `true` enables)
 *   settings.perf.deepScanMatchPool       default OFF (only `true` enables)
 *
 * Env overrides (win over settings when set to '0' / '1'), mirroring the
 * FLEET_CLUSTER pattern in src/cluster/index.js, so off/on can be measured
 * without editing the user's settings:
 *
 *   FLEET_TELEMETRY           '0' | '1'
 *   FLEET_PERF_TRAY_BUSY      '0' | '1'
 *   FLEET_PERF_DS_MATCH_POOL  '0' | '1'
 *
 * Phase 4 communications poller (default OFF; see resolveCommsFlags below):
 *
 *   settings.comms.mainProcessPolling 'off'|'shadow'|'on' / FLEET_COMMS_POLLING
 *   settings.comms.channelWatchClaims  default OFF (only `true` enables) /
 *                                      FLEET_COMMS_CHANNEL_CLAIMS '0' | '1'
 *
 * Phase 5 worker supervisor (default OFF; see resolveWorkerFlags below):
 *
 *   settings.workers.supervisor.enabled   default OFF (only `true` enables) /
 *                                         FLEET_WORKERS '0' | '1'
 *   settings.workers.<name>.supervised    default OFF (only `true` enables) /
 *                                         FLEET_WORKER_<UPPER_SNAKE> '0' | '1'
 *   (<name> in WORKER_NAMES; a per-worker `true` with the supervisor off
 *   means the legacy timer keeps ownership.)
 *
 * Phase 4b Slack poll speed-ups (all default OFF; see resolveSlackSpeedupFlags):
 *
 *   settings.comms.speedup.{dmPeerCache, dmSkipUnchanged, pmAlertSharedHistory,
 *     laneConcurrency, laneTierPacing, laneFairness} / FLEET_SLACK_*
 *   (S3 threadReplyReuse is deferred to its own round and is not a flag here.)
 *
 * Phase 9 auth coordination (all default OFF; see resolveAuthCoordFlags):
 *
 *   settings.auth.singleFlight          / FLEET_AUTH_SINGLE_FLIGHT          '0' | '1'
 *   settings.auth.singleOwner.aea       / FLEET_AUTH_SINGLE_OWNER_AEA       '0' | '1'
 *   settings.auth.singleOwner.reconnect / FLEET_AUTH_SINGLE_OWNER_RECONNECT '0' | '1'
 *
 * Auth propagation (default OFF; see resolveAuthPropagationFlags):
 *
 *   settings.auth.propagation.enabled   / FLEET_AUTH_PROPAGATION            '0' | '1'
 *
 * Phase 7 durable jobs (all default OFF; see resolveJobsFlags below):
 *
 *   settings.jobs.durable.enabled / FLEET_JOBS_DURABLE '0' | '1'
 *   settings.jobs.<type>.durable  / FLEET_JOBS_<UPPER_SNAKE> '0' | '1'
 *
 * Phase 8 worker isolation (all default OFF; see resolveWorkerIsolationFlags):
 *
 *   settings.workers.isolation.enabled   / FLEET_WORKERS_ISOLATION           '0' | '1'
 *   settings.workers.isolation.canonical / FLEET_WORKERS_ISOLATION_CANONICAL '0' | '1'
 *   (effective only with settings.workers.supervisor.enabled as well)
 *
 * Just Me context reader (default OFF; see resolveJustMeContextFlags below):
 *
 *   settings.comms.justMeReadContext / FLEET_JUSTME_READ_CONTEXT '0' | '1'
 *
 * On-demand DBR lookup (default OFF; see resolveDbrLookupFlags below):
 *
 *   settings.ai.dbrLookup / FLEET_AI_DBR_LOOKUP '0' | '1'
 *
 * Carrier Intel (default ON; see resolveCarrierIntelFlags): settings.ai.carrierIntel / FLEET_AI_CARRIER_INTEL '0' | '1'
 *
 * Structured extraction (default ON; see resolveExtractFlags below; read per call):
 *
 *   settings.extract.enabled  / FLEET_EXTRACT           '0' | '1'
 *   settings.extract.aiOutput / FLEET_EXTRACT_AI_OUTPUT '0' | '1'  (forced off without enabled)
 *   settings.extract.reviewRounds 0..2 (default 1), settings.extract.reviewMaxPerRun 0..200 (default 200)
 *
 * Fleet DBR server SCAC coverage query (default OFF; see resolveDbrServerFilterFlags; read per call):
 *
 *   settings.dbr.serverScacFilter / FLEET_DBR_SERVER_SCAC '0' | '1'
 *
 * Relay writes approval gate (default: approval REQUIRED; see resolveWriteFlags; read per write):
 *
 *   settings.writes.requireApproval (only `false` disables)  — NO env override
 *
 * Aki AI lane (enabled default ON; only used by the Aki preference modes; see
 * resolveAiAkiFlags below):
 *
 *   settings.ai.aki.enabled        (!== false, default ON) / FLEET_AI_AKI '0' | '1'
 *   settings.ai.aki.allowUntrusted (=== true, default OFF) emails/attachments/links may go to Aki
 *   settings.ai.aki.profile / model  validated name strings, else '' (Aki default)
 *   settings.ai.aki.concurrency    integer 1..4 (default 2)
 *   settings.ai.aki.timeoutMs      integer 10000..600000 (default 120000)
 *
 * Amazon Quick AI lane (enabled default ON; only used by the Quick preference
 * modes; see resolveAiQuickFlags below):
 *
 *   settings.ai.quick.enabled        (!== false, default ON) / FLEET_AI_QUICK '0' | '1'
 *   settings.ai.quick.allowUntrusted (=== true, default OFF) emails/attachments/links may go to Quick
 *   settings.ai.quick.concurrency    integer 1..2 (default 2)
 *   settings.ai.quick.timeoutMs      integer 10000..600000 (default 120000)
 *   settings.ai.quick.agentId        validated name string, else '' (template's agent)
 *   settings.ai.quick.privateMode    (!== false, default ON)
 *   settings.ai.quick.chatUrl        '' or https://<x>.quicksight.aws.amazon.com/... (<= 500 chars)
 *
 * Long Dwell "Preview, then write" SharePoint sheet (default OFF; see
 * resolveLongDwellSpFlags below; read on every IPC call, not memoized):
 *
 *   settings.longDwell.sharepointWrite       / FLEET_LONGDWELL_SP_WRITE  '0' | '1'  (master)
 *   settings.longDwell.sharepointWriteCommit / FLEET_LONGDWELL_SP_COMMIT '0' | '1'  (forced off without master)
 *   settings.longDwell.sharepointGuard       'modified-recheck' (default) | 'if-match'
 *
 * Email Triage Intelligence (all default OFF; see resolveEmailIntelFlags below):
 *
 *   settings.email.intel.enabled        / FLEET_EMAIL_INTEL           '0' | '1'  (master)
 *   settings.email.intel.capture        / FLEET_EMAIL_INTEL_CAPTURE   '0' | '1'
 *   settings.email.intel.multiRecipient / FLEET_EMAIL_INTEL_MULTI     '0' | '1'
 *   settings.email.intel.timelineWrites / FLEET_EMAIL_INTEL_TIMELINE  '0' | '1'
 *   settings.email.intel.actionsView    / FLEET_EMAIL_INTEL_ACTIONS   '0' | '1'
 *   settings.email.intel.threadReplies  / FLEET_EMAIL_INTEL_REPLIES   '0' | '1'
 *   settings.email.intel.attachments    / FLEET_EMAIL_INTEL_ATTACH    '0' | '1'
 *   (a sub-flag only takes effect when its dependencies are effective; the
 *   chain is documented at resolveEmailIntelFlags. Read once per process by
 *   src/email-intel/flags.js and memoized, restart to change.)
 *
 * Read at point of use (startup / once per run), never per tick.
 */

function _obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }

function _envBool(env, name) {
  const v = env && env[name];
  if (v === '1') return true;
  if (v === '0') return false;
  return null;
}

function resolveFlags(settings, env) {
  const s = _obj(settings);
  const t = _obj(s.telemetry);
  const p = _obj(s.perf);
  const flags = {
    telemetryEnabled: t.enabled !== false,
    trayAnimateOnlyWhenBusy: p.trayAnimateOnlyWhenBusy === true,
    deepScanMatchPool: p.deepScanMatchPool === true,
  };
  const eT = _envBool(env, 'FLEET_TELEMETRY');
  if (eT !== null) flags.telemetryEnabled = eT;
  const eTray = _envBool(env, 'FLEET_PERF_TRAY_BUSY');
  if (eTray !== null) flags.trayAnimateOnlyWhenBusy = eTray;
  const eDs = _envBool(env, 'FLEET_PERF_DS_MATCH_POOL');
  if (eDs !== null) flags.deepScanMatchPool = eDs;
  return flags;
}

function load(deps = {}) {
  const env = deps.env || process.env;
  let settings = {};
  try {
    const loadFn = deps.load || require('../store').load;
    settings = loadFn('settings', {}) || {};
  } catch (_) { settings = {}; }
  return resolveFlags(settings, env);
}

// ── Phase 3: AI gateway flags (all default OFF) ─────────────────────────────
//   settings.ai.gateway.priorities      / FLEET_AI_GW_PRIORITIES '0'|'1'
//   settings.ai.gateway.abortOnTimeout  / FLEET_AI_GW_ABORT      '0'|'1'
//   settings.ai.gateway.dedupe          / FLEET_AI_GW_DEDUPE     '0'|'1'
//   settings.ai.gateway.routerDecides   / FLEET_AI_GW_ROUTER     '0'|'1'
//   settings.ai.gateway.reserveSlots    / FLEET_AI_GW_RESERVE    integer 0..4 (default 2)
// Only `=== true` enables; env '0'/'1' wins over settings. Read by relay.js
// through a 15 s cache, never per call.
const AI_GW_RESERVE_DEFAULT = 2;

function _reserve(v) {
  return (Number.isInteger(v) && v >= 0 && v <= 4) ? v : null;
}

function resolveAiGatewayFlags(settings, env) {
  const s = _obj(settings);
  const g = _obj(_obj(s.ai).gateway);
  const flags = {
    priorities: g.priorities === true,
    abortOnTimeout: g.abortOnTimeout === true,
    dedupe: g.dedupe === true,
    routerDecides: g.routerDecides === true,
    reserveSlots: _reserve(g.reserveSlots) != null ? g.reserveSlots : AI_GW_RESERVE_DEFAULT,
  };
  const ePr = _envBool(env, 'FLEET_AI_GW_PRIORITIES');
  if (ePr !== null) flags.priorities = ePr;
  const eAb = _envBool(env, 'FLEET_AI_GW_ABORT');
  if (eAb !== null) flags.abortOnTimeout = eAb;
  const eDd = _envBool(env, 'FLEET_AI_GW_DEDUPE');
  if (eDd !== null) flags.dedupe = eDd;
  const eRt = _envBool(env, 'FLEET_AI_GW_ROUTER');
  if (eRt !== null) flags.routerDecides = eRt;
  const rawRes = env && env.FLEET_AI_GW_RESERVE;
  if (typeof rawRes === 'string' && /^\d+$/.test(rawRes.trim())) {
    const n = _reserve(parseInt(rawRes.trim(), 10));
    if (n != null) flags.reserveSlots = n;
  }
  return flags;
}

function loadAiGateway(deps = {}) {
  const env = deps.env || process.env;
  let settings = {};
  try {
    const loadFn = deps.load || require('../store').load;
    settings = loadFn('settings', {}) || {};
  } catch (_) { settings = {}; }
  return resolveAiGatewayFlags(settings, env);
}

// ── Phase 4: communications poller flags (default OFF) ──────────────────────
//   settings.comms.mainProcessPolling   'off'|'shadow'|'on' / FLEET_COMMS_POLLING        'off'|'shadow'|'on'
//   settings.comms.channelWatchClaims   boolean (=== true)  / FLEET_COMMS_CHANNEL_CLAIMS '0'|'1'
// mainProcessPolling: string (trimmed, case-insensitive) in COMMS_POLLING_MODES,
// anything else -> 'off' (fail safe to today's renderer polling). Read once per
// process by src/slack/poller.js getMode(); channelWatchClaims once per run.
const COMMS_POLLING_MODES = ['off', 'shadow', 'on'];

function _mode(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return COMMS_POLLING_MODES.includes(s) ? s : null;
}

function resolveCommsFlags(settings, env) {
  const c = _obj(_obj(settings).comms);
  const flags = {
    mainProcessPolling: _mode(c.mainProcessPolling) || 'off',
    channelWatchClaims: c.channelWatchClaims === true,
  };
  const eMode = _mode(env && env.FLEET_COMMS_POLLING);
  if (eMode) flags.mainProcessPolling = eMode;
  const eCl = _envBool(env, 'FLEET_COMMS_CHANNEL_CLAIMS');
  if (eCl !== null) flags.channelWatchClaims = eCl;
  return flags;
}

function loadComms(deps = {}) {
  const env = deps.env || process.env;
  let settings = {};
  try {
    const loadFn = deps.load || require('../store').load;
    settings = loadFn('settings', {}) || {};
  } catch (_) { settings = {}; }
  return resolveCommsFlags(settings, env);
}

// ── Phase 5: worker supervisor flags (all default OFF) ──────────────────────
//   settings.workers.supervisor.enabled  boolean (=== true) / FLEET_WORKERS              '0'|'1'
//   settings.workers.<name>.supervised   boolean (=== true) / FLEET_WORKER_<UPPER_SNAKE> '0'|'1'
// Read once by src/workers/supervisor.js init() and memoized (restart to
// change). No new store key: 'settings' is already in the store REGISTRY.
const WORKER_NAMES = [
  'repairIntel', 'emailTriage', 'carrierBriefing', 'longDwell',
  'dailyTasks', 'fasCoverage', 'apiFleetRefresh',
];

const WORKER_ENV = {
  repairIntel: 'FLEET_WORKER_REPAIR_INTEL',
  emailTriage: 'FLEET_WORKER_EMAIL_TRIAGE',
  carrierBriefing: 'FLEET_WORKER_CARRIER_BRIEFING',
  longDwell: 'FLEET_WORKER_LONG_DWELL',
  dailyTasks: 'FLEET_WORKER_DAILY_TASKS',
  fasCoverage: 'FLEET_WORKER_FAS_COVERAGE',
  apiFleetRefresh: 'FLEET_WORKER_API_FLEET_REFRESH',
};

function resolveWorkerFlags(settings, env) {
  const w = _obj(_obj(settings).workers);
  const flags = {
    supervisorEnabled: _obj(w.supervisor).enabled === true,
    supervised: {},
  };
  const eSup = _envBool(env, 'FLEET_WORKERS');
  if (eSup !== null) flags.supervisorEnabled = eSup;
  for (const name of WORKER_NAMES) {
    let on = _obj(w[name]).supervised === true;
    const e = _envBool(env, WORKER_ENV[name]);
    if (e !== null) on = e;
    flags.supervised[name] = on;
  }
  return flags;
}

function loadWorkers(deps = {}) {
  const env = deps.env || process.env;
  let settings = {};
  try {
    const loadFn = deps.load || require('../store').load;
    settings = loadFn('settings', {}) || {};
  } catch (_) { settings = {}; }
  return resolveWorkerFlags(settings, env);
}

// ── Phase 4b: Slack poll speed-ups (all default OFF) ─────────────────────────
//   settings.comms.speedup.dmPeerCache          bool (=== true)     / FLEET_SLACK_DM_PEER_CACHE      '0'|'1'
//   settings.comms.speedup.dmSkipUnchanged      'off'|'shadow'|'on' / FLEET_SLACK_DM_SKIP_UNCHANGED  'off'|'shadow'|'on'
//   settings.comms.speedup.pmAlertSharedHistory bool (=== true)     / FLEET_SLACK_PM_SHARED_HISTORY  '0'|'1'
//   settings.comms.speedup.laneConcurrency      integer 1..4 (1)    / FLEET_SLACK_LANE_CONCURRENCY   '1'..'4'
//   settings.comms.speedup.laneTierPacing       bool (=== true)     / FLEET_SLACK_LANE_TIER_PACING   '0'|'1'
//   settings.comms.speedup.laneFairness         bool (=== true)     / FLEET_SLACK_LANE_FAIRNESS      '0'|'1'
//     (fair lane: write priority + round-robin reads by origin; only with
//      laneConcurrency 1 and laneTierPacing off, otherwise ignored)
// Modes (settings and env) are trimmed + case-insensitive; anything outside
// off|shadow|on is 'off' in settings and ignored in env. laneConcurrency must be
// a JS integer 1..4 in settings (anything else -> 1); env accepts digit strings
// resolving to 1..4 only. Separate resolver so resolveCommsFlags is unchanged.
// S3 (threadReplyReuse) is deferred and deliberately absent.
// S1/S2/S4 are read once per engine run; S5/S6 once per process by slack_send.
const SPEEDUP_MODES = ['off', 'shadow', 'on'];
const LANE_CONCURRENCY_MAX = 4;

function _spMode(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return SPEEDUP_MODES.includes(s) ? s : null;
}

function _laneK(v) {
  return (Number.isInteger(v) && v >= 1 && v <= LANE_CONCURRENCY_MAX) ? v : null;
}

function resolveSlackSpeedupFlags(settings, env) {
  const sp = _obj(_obj(_obj(settings).comms).speedup);
  const flags = {
    dmPeerCache: sp.dmPeerCache === true,
    dmSkipUnchanged: _spMode(sp.dmSkipUnchanged) || 'off',
    pmAlertSharedHistory: sp.pmAlertSharedHistory === true,
    laneConcurrency: _laneK(sp.laneConcurrency) || 1,
    laneTierPacing: sp.laneTierPacing === true,
    laneFairness: sp.laneFairness === true,
  };
  const eP = _envBool(env, 'FLEET_SLACK_DM_PEER_CACHE');
  if (eP !== null) flags.dmPeerCache = eP;
  const eS = _spMode(env && env.FLEET_SLACK_DM_SKIP_UNCHANGED);
  if (eS) flags.dmSkipUnchanged = eS;
  const eH = _envBool(env, 'FLEET_SLACK_PM_SHARED_HISTORY');
  if (eH !== null) flags.pmAlertSharedHistory = eH;
  const rawK = env && env.FLEET_SLACK_LANE_CONCURRENCY;
  if (typeof rawK === 'string' && /^\d+$/.test(rawK.trim())) {
    const k = _laneK(parseInt(rawK.trim(), 10));
    if (k) flags.laneConcurrency = k;
  }
  const eT = _envBool(env, 'FLEET_SLACK_LANE_TIER_PACING');
  if (eT !== null) flags.laneTierPacing = eT;
  const eF = _envBool(env, 'FLEET_SLACK_LANE_FAIRNESS');
  if (eF !== null) flags.laneFairness = eF;
  return flags;
}

function loadSlackSpeedup(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveSlackSpeedupFlags(settings, env);
  } catch (_) {
    return resolveSlackSpeedupFlags({}, {});
  }
}

// ── Phase 9: auth coordination flags (all default OFF) ──────────────────────
//   settings.auth.singleFlight          boolean (=== true) / FLEET_AUTH_SINGLE_FLIGHT          '0'|'1'
//   settings.auth.singleOwner.aea       boolean (=== true) / FLEET_AUTH_SINGLE_OWNER_AEA       '0'|'1'
//   settings.auth.singleOwner.reconnect boolean (=== true) / FLEET_AUTH_SINGLE_OWNER_RECONNECT '0'|'1'
// Read once per process: auth.js memoizes on first use, app.js at heartbeat setup,
// startOnlineReauthWatch at subscribe time. Restart to change. No new store key:
// 'settings' is already in the store REGISTRY; settings.auth is unused today.
const AUTH_COORD_ENV = {
  singleFlight: 'FLEET_AUTH_SINGLE_FLIGHT',
  singleOwnerAea: 'FLEET_AUTH_SINGLE_OWNER_AEA',
  singleOwnerReconnect: 'FLEET_AUTH_SINGLE_OWNER_RECONNECT',
};

function resolveAuthCoordFlags(settings, env) {
  const a = _obj(_obj(settings).auth);
  const so = _obj(a.singleOwner);
  const flags = {
    singleFlight: a.singleFlight === true,
    singleOwnerAea: so.aea === true,
    singleOwnerReconnect: so.reconnect === true,
  };
  for (const k of Object.keys(AUTH_COORD_ENV)) {
    const e = _envBool(env, AUTH_COORD_ENV[k]);
    if (e !== null) flags[k] = e;
  }
  return flags;
}

function loadAuthCoord(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveAuthCoordFlags(settings, env);
  } catch (_) {
    return resolveAuthCoordFlags({}, {});
  }
}

// ── Auth propagation (default OFF) ──────────────────────────────────────────
//   settings.auth.propagation.enabled  boolean (=== true) / FLEET_AUTH_PROPAGATION '0'|'1'
// Separate resolver so resolveAuthCoordFlags (Phase 9) is unchanged. Read once
// per process and memoized by src/auth/auth-report.js isEnabled() (restart to
// change). No new store key: 'settings' is already in the store REGISTRY.
const AUTH_PROPAGATION_ENV = { enabled: 'FLEET_AUTH_PROPAGATION' };

function resolveAuthPropagationFlags(settings, env) {
  const p = _obj(_obj(_obj(settings).auth).propagation);
  const flags = { enabled: p.enabled === true };
  const e = _envBool(env, AUTH_PROPAGATION_ENV.enabled);
  if (e !== null) flags.enabled = e;
  return flags;
}

function loadAuthPropagation(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveAuthPropagationFlags(settings, env);
  } catch (_) {
    return { enabled: false };
  }
}

// ── Phase 7: durable job lifecycle (all default OFF) ─────────────────────────
//   settings.jobs.durable.enabled   boolean (=== true) / FLEET_JOBS_DURABLE            '0'|'1'
//   settings.jobs.<type>.durable    boolean (=== true) / FLEET_JOBS_<UPPER_SNAKE>      '0'|'1'
// Effective for a type = enabled && type flag && type adopted (every type is
// adopted; longDwellAiFill was adopted in the Phase 7 follow-up). Read once by
// src/jobs/index.js init() and memoized (restart to change).
// emailTriage (email-intel FEAT-008, NFR-12): settings.jobs.emailTriage.durable /
// FLEET_JOBS_EMAIL_TRIAGE; used only by src/email-intel/reliability/job.js.
const JOB_TYPES = ['deepScan', 'repairIntel', 'longDwellAiFill', 'rcaAutofill', 'emailTriage', 'autopilotInvestigate'];
const JOB_ENV = {
  deepScan: 'FLEET_JOBS_DEEP_SCAN',
  repairIntel: 'FLEET_JOBS_REPAIR_INTEL',
  longDwellAiFill: 'FLEET_JOBS_LONG_DWELL_AI_FILL',
  rcaAutofill: 'FLEET_JOBS_RCA_AUTOFILL',
  emailTriage: 'FLEET_JOBS_EMAIL_TRIAGE',
  autopilotInvestigate: 'FLEET_JOBS_AUTOPILOT_INVESTIGATE',
};

function resolveJobsFlags(settings, env) {
  const j = _obj(_obj(settings).jobs);
  const flags = { enabled: _obj(j.durable).enabled === true, types: {} };
  const eEn = _envBool(env, 'FLEET_JOBS_DURABLE');
  if (eEn !== null) flags.enabled = eEn;
  for (const t of JOB_TYPES) {
    let on = _obj(j[t]).durable === true;
    const e = _envBool(env, JOB_ENV[t]);
    if (e !== null) on = e;
    flags.types[t] = on;
  }
  return flags;
}

function loadJobs(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveJobsFlags(settings, env);
  } catch (_) {
    return resolveJobsFlags({}, {});
  }
}

// ── Phase 8: worker isolation (all default OFF) ──────────────────────────────
//   settings.workers.isolation.enabled    boolean (=== true) / FLEET_WORKERS_ISOLATION           '0'|'1'
//   settings.workers.isolation.canonical  boolean (=== true) / FLEET_WORKERS_ISOLATION_CANONICAL '0'|'1'
// Effective for a group = workers.supervisor.enabled && enabled && group flag;
// the supervisor prerequisite is applied by src/workers/isolation init(), so
// this resolver stays a pure settings/env function. Read once by that init()
// and memoized (restart to change). 'isolation' is not in WORKER_NAMES, so
// resolveWorkerFlags ignores it. No new store key: 'settings' is registered.
const ISOLATION_GROUPS = ['canonical'];
const ISOLATION_ENV = {
  enabled: 'FLEET_WORKERS_ISOLATION',
  canonical: 'FLEET_WORKERS_ISOLATION_CANONICAL',
};

function resolveWorkerIsolationFlags(settings, env) {
  const iso = _obj(_obj(_obj(settings).workers).isolation);
  const flags = { enabled: iso.enabled === true, groups: {} };
  const eEn = _envBool(env, ISOLATION_ENV.enabled);
  if (eEn !== null) flags.enabled = eEn;
  for (const g of ISOLATION_GROUPS) {
    let on = iso[g] === true;
    const e = _envBool(env, ISOLATION_ENV[g]);
    if (e !== null) on = e;
    flags.groups[g] = on;
  }
  return flags;
}

function loadWorkerIsolation(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveWorkerIsolationFlags(settings, env);
  } catch (_) {
    return resolveWorkerIsolationFlags({}, {});
  }
}

// ── Just Me context reader (default OFF) ─────────────────────────────────────
//   settings.comms.justMeReadContext  boolean (=== true) / FLEET_JUSTME_READ_CONTEXT '0'|'1'
// Read once per Just Me job (slack_channel_watch._runJustMeJob) and once per
// DM auto-reply poll (self-DM yield). No new store key: 'settings' is registered.
function resolveJustMeContextFlags(settings, env) {
  const c = _obj(_obj(settings).comms);
  const flags = { readContext: c.justMeReadContext === true };
  const e = _envBool(env, 'FLEET_JUSTME_READ_CONTEXT');
  if (e !== null) flags.readContext = e;
  return flags;
}

function loadJustMeContext(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveJustMeContextFlags(settings, env);
  } catch (_) {
    return resolveJustMeContextFlags({}, {});
  }
}

// ── On-demand DBR lookup (default OFF) ───────────────────────────────────────
//   settings.ai.dbrLookup  boolean (=== true) / FLEET_AI_DBR_LOOKUP '0'|'1'
// Read once per processOrchaAction call. No new store key: 'settings' is registered.
function resolveDbrLookupFlags(settings, env) {
  const flags = { enabled: _obj(_obj(settings).ai).dbrLookup === true };
  const e = _envBool(env, 'FLEET_AI_DBR_LOOKUP');
  if (e !== null) flags.enabled = e;
  return flags;
}

function loadDbrLookup(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveDbrLookupFlags(settings, env);
  } catch (_) {
    return resolveDbrLookupFlags({}, {});
  }
}
// ── Carrier Intel (default ON) ──────────────────────────────────────────────
//   settings.ai.carrierIntel (!== false) / FLEET_AI_CARRIER_INTEL '0'|'1'
// Read once per processOrchaAction call. No new store key: 'settings' is registered.
function resolveCarrierIntelFlags(settings, env) {
  const flags = { enabled: _obj(_obj(settings).ai).carrierIntel !== false };
  const e = _envBool(env, 'FLEET_AI_CARRIER_INTEL');
  if (e !== null) flags.enabled = e;
  return flags;
}
function loadCarrierIntel(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveCarrierIntelFlags(settings, env);
  } catch (_) {
    return resolveCarrierIntelFlags({}, {});
  }
}

// ── Fleet DBR (Daily Call, default ON) ──────────────────────────────────────
//   settings.dbr.fleetData    (!== false) / FLEET_DBR_FLEET_DATA    '0'|'1'
//   settings.dbr.fleetDataAi  (!== false) / FLEET_DBR_FLEET_DATA_AI '0'|'1'
// aiDraft = enabled && fleetDataAi. Read per IPC call / per DBR pull (not memoized).
const FLEET_DBR_ENV = { enabled: 'FLEET_DBR_FLEET_DATA', ai: 'FLEET_DBR_FLEET_DATA_AI' };

function resolveFleetDbrFlags(settings, env) {
  const d = _obj(_obj(settings).dbr);
  let enabled = d.fleetData !== false;
  let ai = d.fleetDataAi !== false;
  const e = _envBool(env, FLEET_DBR_ENV.enabled);
  if (e !== null) enabled = e;
  const a = _envBool(env, FLEET_DBR_ENV.ai);
  if (a !== null) ai = a;
  return { enabled, aiDraft: enabled && ai };
}

function loadFleetDbr(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveFleetDbrFlags(settings, env);
  } catch (_) {
    return resolveFleetDbrFlags({}, {});
  }
}

// ── Structured extraction (Relay + offsite facts; default ON) ──────────────
//   settings.extract.enabled      (!== false, default ON)  / FLEET_EXTRACT            '0'|'1'
//   settings.extract.aiOutput     (!== false, default ON)  / FLEET_EXTRACT_AI_OUTPUT  '0'|'1'
//                                                            (alias FLEET_EXTRACT_AIOUTPUT, used only when the primary is unset)
//   settings.extract.reviewRounds    integer 0..2   (default 1)   — self-review rounds per timeline / trends output
//   settings.extract.reviewMaxPerRun integer 0..200 (default 200) — self-reviews per deep-scan run (trends: per-call deadline only)
//   DBR is not governed by reviewRounds / reviewMaxPerRun: it always runs the merged planner's one review round.
// aiOutput = enabled && aiOutput. Read per call (not memoized). No new store key.
const EXTRACT_ENV = { enabled: 'FLEET_EXTRACT', aiOutput: 'FLEET_EXTRACT_AI_OUTPUT', aiOutputAlias: 'FLEET_EXTRACT_AIOUTPUT' };
const EXTRACT_REVIEW_ROUNDS_DEFAULT = 1;
const EXTRACT_REVIEW_MAX_PER_RUN_DEFAULT = 200;

function resolveExtractFlags(settings, env) {
  const x = _obj(_obj(settings).extract);
  let enabled = x.enabled !== false;
  let ai = x.aiOutput !== false;
  const e = _envBool(env, EXTRACT_ENV.enabled);
  if (e !== null) enabled = e;
  let a = _envBool(env, EXTRACT_ENV.aiOutput);
  if (a === null) a = _envBool(env, EXTRACT_ENV.aiOutputAlias);
  if (a !== null) ai = a;
  return {
    enabled,
    aiOutput: enabled && ai,
    reviewRounds: _intIn(x.reviewRounds, 0, 2, EXTRACT_REVIEW_ROUNDS_DEFAULT),
    reviewMaxPerRun: _intIn(x.reviewMaxPerRun, 0, 200, EXTRACT_REVIEW_MAX_PER_RUN_DEFAULT),
  };
}

function loadExtract(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveExtractFlags(settings, env);
  } catch (_) {
    return resolveExtractFlags({}, {});
  }
}

// ── Fleet DBR server-side SCAC coverage query (default OFF) ─────────────────
//   settings.dbr.serverScacFilter (=== true) / FLEET_DBR_SERVER_SCAC '0'|'1' (env wins)
// Coverage-only: the DBR rows always come from stored fleet data. Read per build call.
const DBR_SERVER_FILTER_ENV = { serverScac: 'FLEET_DBR_SERVER_SCAC' };

function resolveDbrServerFilterFlags(settings, env) {
  const d = _obj(_obj(settings).dbr);
  let serverScac = d.serverScacFilter === true;
  const e = _envBool(env, DBR_SERVER_FILTER_ENV.serverScac);
  if (e !== null) serverScac = e;
  return { serverScac };
}

function loadDbrServerFilter(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveDbrServerFilterFlags(settings, env);
  } catch (_) {
    return resolveDbrServerFilterFlags({}, {});
  }
}

// ── Relay writes approval gate (default: approval REQUIRED) ─────────────────
//   settings.writes.requireApproval (!== false, default TRUE)
// Deliberately NO env override: a stray env var must never turn on automatic
// Relay comment / WR writes. Read per write attempt by src/writes/write-gate.js.
function resolveWriteFlags(settings) {
  return { requireApproval: _obj(_obj(settings).writes).requireApproval !== false };
}

function loadWrites(deps = {}) {
  try {
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveWriteFlags(settings);
  } catch (_) {
    return resolveWriteFlags({});
  }
}

// ── Aki AI lane (enabled default ON) ─────────────────────────────────────────
//   settings.ai.aki.enabled         (!== false)            / FLEET_AI_AKI '0'|'1' (env wins)
//   settings.ai.aki.allowUntrusted  (=== true, default OFF)
//   settings.ai.aki.profile / model string matching AKI_NAME_RE, else ''
//   settings.ai.aki.concurrency     integer 1..4 (default 2)
//   settings.ai.aki.timeoutMs       integer 10000..600000 (default 120000)
// The lane is only used when an Aki preference mode is selected, so enabled
// default ON changes nothing for the other modes. Read by relay.js through a
// cache. No new store key: 'settings' is registered.
const AKI_DEFAULTS = Object.freeze({
  enabled: true, allowUntrusted: false, profile: '', model: '', concurrency: 2, timeoutMs: 120000,
});
const AKI_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,99}$/;

function _akiName(v) { return typeof v === 'string' && AKI_NAME_RE.test(v) ? v : ''; }
function _intIn(v, lo, hi, dflt) { return (Number.isInteger(v) && v >= lo && v <= hi) ? v : dflt; }

function resolveAiAkiFlags(settings, env) {
  const a = _obj(_obj(_obj(settings).ai).aki);
  const flags = {
    enabled: a.enabled !== false,
    allowUntrusted: a.allowUntrusted === true,
    profile: _akiName(a.profile),
    model: _akiName(a.model),
    concurrency: _intIn(a.concurrency, 1, 4, AKI_DEFAULTS.concurrency),
    timeoutMs: _intIn(a.timeoutMs, 10000, 600000, AKI_DEFAULTS.timeoutMs),
  };
  const e = _envBool(env, 'FLEET_AI_AKI');
  if (e !== null) flags.enabled = e;
  return flags;
}

function loadAiAki(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveAiAkiFlags(settings, env);
  } catch (_) {
    return resolveAiAkiFlags({}, {});
  }
}

// ── Amazon Quick AI lane (enabled default ON) ────────────────────────────────
//   settings.ai.quick.enabled         (!== false)            / FLEET_AI_QUICK '0'|'1' (env wins)
//   settings.ai.quick.allowUntrusted  (=== true, default OFF)
//   settings.ai.quick.concurrency     integer 1..2 (default 2)
//   settings.ai.quick.timeoutMs       integer 10000..600000 (default 120000)
//   settings.ai.quick.agentId         string matching AKI_NAME_RE, else '' (template's agent)
//   settings.ai.quick.privateMode     (!== false, default ON)
//   settings.ai.quick.chatUrl         '' or https URL on a *.quicksight.aws.amazon.com host, <= 500 chars
// The lane is only used when a Quick preference mode is selected. Read by
// relay.js through a cache. No new store key: 'settings' is registered.
const QUICK_DEFAULTS = Object.freeze({
  enabled: true, allowUntrusted: false, concurrency: 2, timeoutMs: 120000, agentId: '', privateMode: true, chatUrl: '',
});
const QUICK_CHAT_HOST_RE = /^[a-z0-9-]+\.quicksight\.aws\.amazon\.com$/i;
let _quickAgentWarned = false;

function _quickChatUrl(v) {
  if (typeof v !== 'string' || v === '' || v.length > 500) return '';
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && QUICK_CHAT_HOST_RE.test(u.hostname) ? v : '';
  } catch (_) { return ''; }
}

function resolveAiQuickFlags(settings, env) {
  const q = _obj(_obj(_obj(settings).ai).quick);
  const agentId = _akiName(q.agentId);
  if (!agentId && q.agentId !== undefined && q.agentId !== '' && !_quickAgentWarned) {
    _quickAgentWarned = true;
    try { require('../utils/logger')('perf-flags').warn('[quick] invalid agentId (not logged)'); } catch (_) { /* ignore */ }
  }
  const flags = {
    enabled: q.enabled !== false,
    allowUntrusted: q.allowUntrusted === true,
    concurrency: _intIn(q.concurrency, 1, 2, QUICK_DEFAULTS.concurrency),
    timeoutMs: _intIn(q.timeoutMs, 10000, 600000, QUICK_DEFAULTS.timeoutMs),
    agentId,
    privateMode: q.privateMode !== false,
    chatUrl: _quickChatUrl(q.chatUrl),
  };
  const e = _envBool(env, 'FLEET_AI_QUICK');
  if (e !== null) flags.enabled = e;
  return flags;
}

function loadAiQuick(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveAiQuickFlags(settings, env);
  } catch (_) {
    return resolveAiQuickFlags({}, {});
  }
}

// ── Quick verify mode ────────────────────────────────────────────────────────
// settings.ai.quick.verify = off | important | everything; env FLEET_AI_VERIFY
// wins. Kept apart from resolveAiQuickFlags (its shape is pinned by tests).
// 'off' is the kill switch and is byte-identical to behaviour without verify.
const VERIFY_DEFAULTS = Object.freeze({ mode: 'important' });
const VERIFY_MODE_SET = new Set(['off', 'important', 'everything']);
function _verifyMode(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return VERIFY_MODE_SET.has(s) ? s : null;
}

function resolveAiVerifyFlags(settings, env) {
  const q = _obj(_obj(_obj(settings).ai).quick);
  let mode = _verifyMode(q.verify) || VERIFY_DEFAULTS.mode;
  const e = _verifyMode(env && env.FLEET_AI_VERIFY);
  if (e) mode = e;
  return { mode };
}

// On a store read error the kill switch fails safe: env value or 'off'. The
// default (important) applies only when the read succeeds and nothing is saved.
function loadAiVerify(deps = {}) {
  const env = deps.env || process.env;
  try {
    const loadFn = deps.load || require('../store').load;
    const settings = loadFn('settings', {}) || {};
    return resolveAiVerifyFlags(settings, env);
  } catch (_) {
    return { mode: _verifyMode(env && env.FLEET_AI_VERIFY) || 'off' };
  }
}
// ── Repair Intel history extras ──────────────────────────────────────────────
//   settings.repairIntel.woSummaries    (=== true, default OFF)  / FLEET_REPAIR_INTEL_WO_SUMMARIES '0'|'1'
//   settings.repairIntel.dealerBackfill (!== false, default ON)  / FLEET_REPAIR_INTEL_DEALER_BACKFILL '0'|'1'
// dealerBackfill is the kill switch for the per-WO detail reads on Build / Fetch New.
// No new store key: 'settings' is registered. Read per IPC call.
const REPAIR_INTEL_ENV = { woSummaries: 'FLEET_REPAIR_INTEL_WO_SUMMARIES', dealerBackfill: 'FLEET_REPAIR_INTEL_DEALER_BACKFILL' };
function resolveRepairIntelFlags(settings, env) {
  const r = _obj(_obj(settings).repairIntel);
  const flags = { woSummaries: r.woSummaries === true, dealerBackfill: r.dealerBackfill !== false };
  const w = _envBool(env, REPAIR_INTEL_ENV.woSummaries);
  if (w !== null) flags.woSummaries = w;
  const d = _envBool(env, REPAIR_INTEL_ENV.dealerBackfill);
  if (d !== null) flags.dealerBackfill = d;
  return flags;
}

function loadRepairIntel(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveRepairIntelFlags(settings, env);
  } catch (_) {
    return resolveRepairIntelFlags({}, {});
  }
}

// ── Long Dwell SharePoint sheet preview/write (default OFF) ──────────────────
// settings.longDwell is distinct from settings.workers.longDwell. The commit
// flag never works without the master flag. Not memoized: read per IPC call.
const LONGDWELL_SP_ENV = { sharepointWrite: 'FLEET_LONGDWELL_SP_WRITE', sharepointWriteCommit: 'FLEET_LONGDWELL_SP_COMMIT' };
function resolveLongDwellSpFlags(settings, env) {
  const l = _obj(_obj(settings).longDwell);
  const flags = {
    sharepointWrite: l.sharepointWrite === true,
    sharepointWriteCommit: l.sharepointWriteCommit === true,
    sharepointGuard: l.sharepointGuard === 'if-match' ? 'if-match' : 'modified-recheck',
  };
  const m = _envBool(env, LONGDWELL_SP_ENV.sharepointWrite);
  if (m !== null) flags.sharepointWrite = m;
  const c = _envBool(env, LONGDWELL_SP_ENV.sharepointWriteCommit);
  if (c !== null) flags.sharepointWriteCommit = c;
  if (!flags.sharepointWrite) flags.sharepointWriteCommit = false;
  return flags;
}
function loadLongDwellSp(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch { settings = {}; }
    return resolveLongDwellSpFlags(settings, env);
  } catch {
    return resolveLongDwellSpFlags({}, {});
  }
}

// ── Email Triage Intelligence (default OFF) ─────────────────────────────────
//   settings.email.intel.<key>  boolean (=== true) / FLEET_EMAIL_INTEL[_<SUFFIX>] '0'|'1'
// Raw value per key = settings value === true, overridden by env '0'/'1' (junk
// ignored). Effective flags apply the dependency chain:
//   capture        = enabled && capture
//   multiRecipient = capture(eff) && multiRecipient
//   actionsView    = multiRecipient(eff) && actionsView
//   timelineWrites = multiRecipient(eff) && timelineWrites && actionsView(eff)
//   threadReplies  = capture(eff) && multiRecipient(eff) && threadReplies
//   attachments    = capture(eff) && multiRecipient(eff) && attachments
// timelineWrites set while actionsView is not effective leaves the system in
// shadow mode and yields the warning 'timelineWrites-needs-actionsView'.
// No new store key for flags: 'settings' is already in the store REGISTRY.
// Outlook REST transport: settings.email.intel.apiTransport / FLEET_EMAIL_INTEL_API '0'|'1' (default OFF).
// Resolved outside `effective` (which keeps exactly its six keys): top-level apiTransport (raw) and
// apiTransportEffective = effective.capture && apiTransport. ON: Email Triage reads and sends only through the
// Outlook REST API (no DOM fallback). OFF: the DOM build, unchanged.
const EMAIL_INTEL_API_ENV = 'FLEET_EMAIL_INTEL_API';
const EMAIL_INTEL_ENV = {
  enabled: 'FLEET_EMAIL_INTEL',
  capture: 'FLEET_EMAIL_INTEL_CAPTURE',
  multiRecipient: 'FLEET_EMAIL_INTEL_MULTI',
  timelineWrites: 'FLEET_EMAIL_INTEL_TIMELINE',
  actionsView: 'FLEET_EMAIL_INTEL_ACTIONS',
  threadReplies: 'FLEET_EMAIL_INTEL_REPLIES',
  attachments: 'FLEET_EMAIL_INTEL_ATTACH',
};

function resolveEmailIntelFlags(settings, env) {
  const i = _obj(_obj(_obj(settings).email).intel);
  const raw = {};
  for (const k of Object.keys(EMAIL_INTEL_ENV)) {
    let on = i[k] === true;
    const e = _envBool(env, EMAIL_INTEL_ENV[k]);
    if (e !== null) on = e;
    raw[k] = on;
  }
  const effective = {};
  effective.capture = raw.enabled && raw.capture;
  effective.multiRecipient = effective.capture && raw.multiRecipient;
  effective.actionsView = effective.multiRecipient && raw.actionsView;
  effective.timelineWrites = effective.multiRecipient && raw.timelineWrites && effective.actionsView;
  effective.threadReplies = effective.capture && effective.multiRecipient && raw.threadReplies;
  effective.attachments = effective.capture && effective.multiRecipient && raw.attachments;
  const warnings = [];
  if (raw.timelineWrites && !effective.actionsView) warnings.push('timelineWrites-needs-actionsView');
  // Outlook REST transport (separate from the pinned `effective` block): raw apiTransport and
  // apiTransportEffective = effective.capture && apiTransport.
  let api = i.apiTransport === true;
  const eApi = _envBool(env, EMAIL_INTEL_API_ENV);
  if (eApi !== null) api = eApi;
  return Object.assign({}, raw, { effective, apiTransport: api, apiTransportEffective: effective.capture && api, warnings });
}

function loadEmailIntel(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveEmailIntelFlags(settings, env);
  } catch (_) {
    return resolveEmailIntelFlags({}, {});
  }
}

// ── Zoom Meetings tab (default OFF) ─────────────────────────────────────────
//   settings.zoom.enabled  boolean (=== true) / FLEET_ZOOM_ENABLED '0'|'1' (env wins, junk ignored)
// Non-flag options (validated, never hardcoded meeting data):
//   settings.zoom.portalHost   tenant portal host, default 'amazon.zoom.us' (must be *.zoom.us)
//   settings.zoom.webAppHost   Zoom web app host,  default 'app.zoom.us'    (must be *.zoom.us)
//   settings.zoom.miniPlayer   'corner' | 'floating', default 'corner'
// Read once at startup (restart to change). No new store key: 'settings' is already in the REGISTRY.
const ZOOM_MEET_ENV = 'FLEET_ZOOM_ENABLED';
const ZOOM_HOST_RE = /^([a-z0-9-]+\.)*zoom\.us$/i;
function _zoomHost(v, dflt) {
  return (typeof v === 'string' && ZOOM_HOST_RE.test(v.trim())) ? v.trim().toLowerCase() : dflt;
}
function resolveZoomMeetFlags(settings, env) {
  const z = _obj(_obj(settings).zoom);
  let enabled = z.enabled === true;
  const e = _envBool(env, ZOOM_MEET_ENV);
  if (e !== null) enabled = e;
  return {
    enabled,
    portalHost: _zoomHost(z.portalHost, 'amazon.zoom.us'),
    webAppHost: _zoomHost(z.webAppHost, 'app.zoom.us'),
    miniPlayer: z.miniPlayer === 'floating' ? 'floating' : 'corner',
  };
}
function loadZoomMeet(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveZoomMeetFlags(settings, env);
  } catch (_) {
    return resolveZoomMeetFlags({}, {});
  }
}

// Zoom AI studio (all default OFF): settings.zoom.{enabled,data,studio,write,obs} === true, or
// FLEET_ZOOM / FLEET_ZOOM_DATA / FLEET_ZOOM_STUDIO / FLEET_ZOOM_WRITE / FLEET_ZOOM_OBS '0'|'1' (env wins
// over settings; FLEET_ZOOM_ENABLED is an alias for FLEET_ZOOM, used only when the primary is unset).
// Effective chain:
//   enabled = raw.enabled
//   data    = enabled && raw.data
//   studio  = enabled && raw.studio
//   write   = data(eff) && raw.write
//   obs     = studio(eff) && raw.obs   (zoom.studio.obs: Studio drives OBS over obs-websocket v5)
// No area effective (data and studio both off) is the flag-OFF parity state, even with enabled:true.
const ZOOM_ENV = { enabled: 'FLEET_ZOOM', data: 'FLEET_ZOOM_DATA', studio: 'FLEET_ZOOM_STUDIO', write: 'FLEET_ZOOM_WRITE', obs: 'FLEET_ZOOM_OBS' };
const ZOOM_ENV_ALIASES = { enabled: ['FLEET_ZOOM_ENABLED'] };

function resolveZoomFlags(settings, env) {
  const z = _obj(_obj(settings).zoom);
  const raw = {};
  for (const k of Object.keys(ZOOM_ENV)) {
    let on = z[k] === true;
    let e = _envBool(env, ZOOM_ENV[k]);
    if (e === null && ZOOM_ENV_ALIASES[k]) {
      for (const a of ZOOM_ENV_ALIASES[k]) { const v = _envBool(env, a); if (v !== null) { e = v; break; } }
    }
    if (e !== null) on = e;
    raw[k] = on;
  }
  const effective = {};
  effective.enabled = raw.enabled;
  effective.data = raw.enabled && raw.data;
  effective.studio = raw.enabled && raw.studio;
  effective.write = effective.data && raw.write;
  effective.obs = effective.studio && raw.obs;
  const warnings = [];
  if (raw.write && !effective.data) warnings.push('write-needs-data');
  if (raw.obs && !effective.studio) warnings.push('obs-needs-studio');
  if (raw.enabled && !raw.data && !raw.studio) warnings.push('enabled-without-area');
  return Object.assign({}, raw, { effective, warnings });
}

function loadZoom(deps = {}) {
  try {
    const env = deps.env || process.env;
    let settings = {};
    try {
      const loadFn = deps.load || require('../store').load;
      settings = loadFn('settings', {}) || {};
    } catch (_) { settings = {}; }
    return resolveZoomFlags(settings, env);
  } catch (_) {
    return resolveZoomFlags({}, {});
  }
}

module.exports = {
  resolveZoomMeetFlags, loadZoomMeet, ZOOM_MEET_ENV,
  resolveFlags, load, resolveAiGatewayFlags, loadAiGateway, AI_GW_RESERVE_DEFAULT,
  resolveCommsFlags, loadComms, COMMS_POLLING_MODES,
  resolveWorkerFlags, loadWorkers, WORKER_NAMES, WORKER_ENV,
  resolveSlackSpeedupFlags, loadSlackSpeedup, SPEEDUP_MODES, LANE_CONCURRENCY_MAX,
  resolveAuthCoordFlags, loadAuthCoord, AUTH_COORD_ENV,
  resolveAuthPropagationFlags, loadAuthPropagation, AUTH_PROPAGATION_ENV,
  resolveJobsFlags, loadJobs, JOB_TYPES, JOB_ENV,
  resolveWorkerIsolationFlags, loadWorkerIsolation, ISOLATION_GROUPS, ISOLATION_ENV,
  resolveJustMeContextFlags, loadJustMeContext,
  resolveDbrLookupFlags, loadDbrLookup,
  resolveCarrierIntelFlags, loadCarrierIntel,
  resolveFleetDbrFlags, loadFleetDbr, FLEET_DBR_ENV,
  resolveExtractFlags, loadExtract, EXTRACT_ENV,
  resolveDbrServerFilterFlags, loadDbrServerFilter, DBR_SERVER_FILTER_ENV,
  resolveWriteFlags, loadWrites,
  resolveAiAkiFlags, loadAiAki, AKI_DEFAULTS,
  resolveAiQuickFlags, loadAiQuick, QUICK_DEFAULTS,
  resolveAiVerifyFlags, loadAiVerify, VERIFY_DEFAULTS,
  resolveRepairIntelFlags, loadRepairIntel, REPAIR_INTEL_ENV,
  resolveLongDwellSpFlags, loadLongDwellSp, LONGDWELL_SP_ENV,
  resolveEmailIntelFlags, loadEmailIntel, EMAIL_INTEL_ENV, EMAIL_INTEL_API_ENV,
  resolveZoomFlags, loadZoom, ZOOM_ENV, ZOOM_ENV_ALIASES,
};
