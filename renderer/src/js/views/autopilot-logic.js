/**
 * views/autopilot-logic.js -- pure helpers for the Autopilot dashboard (§B12.2, plan R13, R14).
 *
 * Pure: no DOM access and no IPC. Every value returned for display is a plain string; the view
 * sets it with textContent / setAttribute only.
 */

export const STATE_BADGES = Object.freeze({
  DETECTED: { label: 'Detected', tone: 'info' },
  QUEUED: { label: 'Queued', tone: 'info' },
  INVESTIGATING: { label: 'Investigating', tone: 'busy' },
  ANALYZING: { label: 'Analyzing', tone: 'busy' },
  RECOMMENDATION_READY: { label: 'Recommendation ready', tone: 'action' },
  MONITORING: { label: 'Monitoring', tone: 'ok' },
  RESOLVED: { label: 'Resolved', tone: 'ok' },
  WAITING_FOR_DATA: { label: 'Waiting for data', tone: 'warn' },
  AUTH_REQUIRED: { label: 'Sign-in needed', tone: 'warn' },
  FAILED: { label: 'Failed', tone: 'bad' },
  PAUSED: { label: 'Paused', tone: 'mute' },
  NEEDS_REVIEW: { label: 'Needs review', tone: 'action' },
});

/** stateBadge(state) -> { label, tone, className } */
export function stateBadge(state) {
  const b = STATE_BADGES[state] || { label: String(state || 'Unknown'), tone: 'mute' };
  return { label: b.label, tone: b.tone, className: 'ap-badge ap-badge--' + b.tone };
}

// Detection reason codes (constants.REASONS) -> plain sentences.
export const REASON_SENTENCES = Object.freeze({
  OOS: 'The unit is out of service in AAP.',
  DWELL_EXCEEDED: 'The unit has been down longer than the configured number of days.',
  LONG_DWELL_LISTED: 'The unit is listed on the AAP long-dwell tracker.',
  ETA_OVERDUE_VERIFIED: 'A verified repair ETC has passed.',
  ETA_PAST_UNVERIFIED: 'An ETC date has passed, but it does not come from an authoritative source.',
  ETA_NOT_PROVIDED: 'No source gives a repair ETC.',
  UPDATE_STALE: 'There is no recent vendor update.',
  ANNOTATION_STALE: 'The long-dwell note is out of date.',
  WAITING_PARTS: 'The repair is waiting for parts.',
  WAITING_ESTIMATE_APPROVAL: 'The repair is waiting for an estimate or approval.',
  AWAITING_SCHEDULING: 'The repair is waiting to be scheduled.',
  STATUS_CONFLICT: 'Sources disagree on the repair status.',
  REPAIRED_UNVERIFIED: 'A source says the repair is done, but AAP still shows the unit down.',
  RECURRING_DEFECT: 'The unit has a recurring defect in its repair history.',
  DOWN_SINCE_UNKNOWN: 'The down-since time is unknown.',
});

export function reasonSentence(code) {
  return REASON_SENTENCES[code] || ('Reason code: ' + String(code == null ? 'none' : code));
}

// ap_event reason codes -> plain sentences (the case drawer's "Why" history).
const EVENT_SENTENCES = Object.freeze({
  new: 'Opened by detection.',
  oos_rule: 'Opened because the unit has been down longer than the configured days.',
  hard_condition: 'Opened because of a verified overdue ETC, a status conflict or an unverified repair.',
  long_dwell: 'Opened because the unit is on the long-dwell tracker.',
  manual: 'Re-run requested by a user.',
  harness: 'Re-run by the acceptance harness.',
  recovered: 'Re-queued after the app restarted during a run.',
  crash: 'A previous run did not finish.',
  crash_loop: 'Stopped retrying after repeated interrupted runs.',
  unchanged: 'Evidence has not changed since the last run, so the conclusion was kept.',
  evidence_unchanged: 'Evidence has not changed since the last run, so the conclusion was kept.',
  evidence_changed: 'Cached evidence for the unit changed.',
  scheduled: 'The scheduled review time arrived.',
  auth_restored: 'Sign-in is healthy again.',
  retry_due: 'The retry time arrived.',
  resolved: 'AAP shows the unit Active on a newer API build.',
  aap_active: 'AAP shows the unit Active on a newer API build.',
  unit_missing: 'The unit was missing from two AAP builds.',
  lifecycle_not_active: 'The unit is no longer down, but its lifecycle is not Active.',
  non_api_lifecycle: 'The unit is no longer down, but the row did not come from the AAP API.',
  no_down_observation: 'The unit is no longer down, but Autopilot never saw it down on a build.',
  out_of_scope: 'Paused because the unit left the pilot scope.',
  in_scope: 'The unit is back in the pilot scope.',
  feature_off: 'Paused because the investigation type was turned off.',
  feature_on: 'The investigation type was turned on again.',
  master_pause: 'Paused by the Pause control.',
  master_stop: 'Stopped by the Stop control.',
  master_on: 'Autopilot was turned on again.',
  resume: 'Resumed by a user.',
  shutdown: 'The app shut down during the run; it will run again.',
  budget: 'The tick ran out of time; the case will run again.',
  reconfigure: 'The schedule changed during the run; it will run again.',
  no_row: 'The unit has no AAP fleet row.',
  fleet_red: 'AAP fleet data is too old to use.',
  fleet_grey: 'AAP fleet data has not loaded recently.',
  analyze: 'Analysis started.',
  planned: 'Source plan recorded.',
  acknowledge: 'A user acknowledged the recommendation.',
  accept: 'A user accepted the review item.',
  rerun: 'A user asked for a re-run.',
  ok: 'The AI analysis passed validation.',
  invalid: 'The AI output failed validation; a deterministic recommendation was used.',
  timeout: 'The AI timed out; a deterministic recommendation was used.',
  unavailable: 'The AI was unavailable; a deterministic recommendation was used.',
  skipped_cap: 'The daily AI cap was reached; a deterministic recommendation was used.',
  skipped_busy: 'Other AI work was waiting; a deterministic recommendation was used.',
  not_needed: 'The case needed no AI judgment.',
  disabled: 'AI investigation is turned off.',
  interrupted: 'The AI call was interrupted; it will be retried later.',
});

/** eventSentence(ev) -> plain sentence for one ap_event row. */
export function eventSentence(ev) {
  const e = ev || {};
  const raw = e.reason_code == null ? '' : String(e.reason_code);
  if (raw.startsWith('eta_due:')) return 'The ETC date ' + raw.slice(8) + ' arrived.';
  if (raw.startsWith('aborted:')) return 'The run stopped early (' + (EVENT_SENTENCES[raw.slice(8)] || raw.slice(8)) + ').';
  if (raw.startsWith('resumed:')) return 'Resumed from the ' + raw.slice(8) + ' checkpoint.';
  const base = EVENT_SENTENCES[raw] || (raw ? 'Reason code: ' + raw : '');
  if (e.kind === 'transition' && e.to_state) {
    const to = stateBadge(e.to_state).label;
    return base ? 'Moved to ' + to + '. ' + base : 'Moved to ' + to + '.';
  }
  if (e.kind === 'detection' && raw === 'reasons_changed') return 'Detection reasons changed.';
  return base || String(e.kind || 'event');
}

/** formatTime(ms) -> local date-time string, or '—'. */
export function formatTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function _str(v) {
  if (v == null) return '';
  return typeof v === 'string' ? v : (typeof v === 'object' ? JSON.stringify(v) : String(v));
}

/**
 * evidenceRows(findings, conflicts) -> row models for the evidence table.
 * Every display value is a plain string (untrusted text is never escaped or parsed here;
 * the view renders it with textContent).
 */
export function evidenceRows(findings, conflicts) {
  const inConflict = new Set();
  for (const ids of Object.values(conflicts || {})) for (const id of ids || []) inConflict.add(id);
  return (Array.isArray(findings) ? findings : []).map((f) => ({
    evidenceId: _str(f.evidence_id),
    source: _str(f.source),
    field: _str(f.field),
    value: _str(f.value_text),
    observed: formatTime(f.observed_at),
    retrieved: formatTime(f.retrieved_at),
    freshness: _str(f.freshness),
    confidence: Number.isFinite(f.confidence) ? f.confidence.toFixed(2) : '',
    trust: f.trust === 'untrusted_text' ? 'untrusted text' : _str(f.trust),
    authority: _str(f.authority_tag),
    conflictGroup: f.cited_from_run ? '' : _str(f.conflict_group),
    conflict: !f.cited_from_run && (!!f.conflict_group || inConflict.has(f.evidence_id)),
    // A cited row from an earlier run (getCase merges it so the stored recommendation stays traceable).
    earlierRun: !!f.cited_from_run,
    runId: _str(f.run_id),
  }));
}

/** recheckLabel(case) -> 'Autopilot will re-check by <time>' or ''. Never a deadline. */
export function recheckLabel(c) {
  const k = c || {};
  const ts = [k.next_attempt_at, k.next_review_at].filter(Number.isFinite);
  if (!ts.length || k.state === 'RESOLVED' || k.state === 'PAUSED') return '';
  return 'Autopilot will re-check by ' + formatTime(Math.min(...ts));
}

/** caseRow(case) -> the cases-table row model. */
export function caseRow(c) {
  const k = c || {};
  return {
    caseId: _str(k.case_id),
    unit: _str(k.unit_id),
    domicile: _str(k.domicile),
    state: stateBadge(k.state),
    primaryReason: k.primary_reason ? reasonSentence(k.primary_reason) : '',
    primaryReasonCode: _str(k.primary_reason),
    daysDown: Number.isFinite(k.days_down) ? String(Math.floor(k.days_down)) : '—',
    etc: k.eta && k.eta.status ? String(k.eta.status).replace(/_/g, ' ').toLowerCase() + (k.eta.date ? ' ' + k.eta.date : '') : '—',
    recheck: recheckLabel(k),
    priority: Number.isFinite(k.priority) ? String(k.priority) : '0',
  };
}

/**
 * supervisorBanner(status, { restartPending }) -> null | { text, buttonLabel, buttonDisabled }
 * Shown whenever the master switch is ON and the worker supervisor is off (D-2, R13).
 */
export function supervisorBanner(status, opts) {
  const s = status || {};
  if (!s.enabled || s.supervisorEnabled) return null;
  if (s.supervisorEnvOverride === '0') {
    return { text: 'Supervisor disabled by the FLEET_WORKERS environment variable', buttonLabel: 'Enable supervisor (restart required)', buttonDisabled: true };
  }
  if (opts && opts.restartPending) {
    return { text: 'Restart the app to start Autopilot', buttonLabel: 'Enable supervisor (restart required)', buttonDisabled: true };
  }
  return {
    text: 'Autopilot runs under the worker supervisor, which is off. Enable it and restart the app to start Autopilot.',
    buttonLabel: 'Enable supervisor (restart required)',
    buttonDisabled: false,
  };
}

/** runButtons(status) -> { runNowDisabled, harnessDisabled, harnessHint } */
export function runButtons(status) {
  const s = status || {};
  const supOff = !s.supervisorEnabled;
  const notRunning = s.runState !== 'running';
  const off = !s.enabled;
  let hint = '';
  if (off) hint = 'Autopilot is off.';
  else if (supOff) hint = 'The worker supervisor is off.';
  else if (notRunning) hint = 'Autopilot is ' + (s.runState || 'not running') + '.';
  else if (s.harnessRanToday) hint = 'The harness already ran today.';
  return {
    runNowDisabled: off || supOff || notRunning,
    harnessDisabled: off || supOff || notRunning || !!s.harnessRanToday,
    harnessHint: hint,
  };
}

export const LIVE_READS_TEXT = 'Live reads (approval item 5): AAP getService and Decisiv case status/activity, only on an already-open session (warm-only). Investigation tools read the cache first and make at most one warm-only live read per source per run; they never start a sign-in. DTNA and Aperia use cached data.';
export const SHADOW_TEXT = 'Shadow mode: nothing is sent. Autopilot only reads and records recommendations.';
export const APPROVAL_TEXT = 'Approval mode: drafts wait for your approval. Nothing goes to a dealer until you send it. Dealer questions go to your Just Me DM.';
export const OFF_TEXT = 'Autopilot follow-ups are off: nothing is drafted, staged or sent.';
export const LOCKED_WRITE_TEXT = 'Not available in V2 (shadow mode)';
export const PROPOSAL_BADGE = 'Proposal — not published to the unit timeline';
export const APPROVAL_BADGE = 'Requires approval — not executed in V1';

export const WRITE_LABELS = Object.freeze({
  slackReplies: 'Automatic Slack replies',
  emailReplies: 'Email replies',
  vendorFollowUps: 'Vendor follow-ups',
  woCreate: 'Work order creation',
  woUpdate: 'Work order updates',
  lifecycleChange: 'Lifecycle changes',
  estimateApproval: 'Estimate approvals',
  externalEscalation: 'External escalations',
  futureAutonomous: 'Future autonomous workflows',
});

export const PROTECTION_LABELS = Object.freeze({
  permissions: 'Permissions',
  securityChecks: 'Security checks',
  approvalEnforcement: 'Approval enforcement',
  auditLogging: 'Audit logging',
  duplicateActionProtection: 'Duplicate-action protection',
});

export const FEATURE_LABELS = Object.freeze({
  oosInvestigation: 'OOS investigation',
  longDwellInvestigation: 'Long-Dwell investigation',
  evidenceCollection: 'Automated evidence collection',
  aiInvestigation: 'AI investigation and prioritization',
  localHistory: 'Local investigation history',
  liveReads: 'Live reads',
});

/** unitsNotInFleet(status) -> string[] (R14) */
export function unitsNotInFleet(status) {
  const l = status && status.scope && Array.isArray(status.scope.unitsNotInFleet) ? status.scope.unitsNotInFleet : [];
  return l.map((u) => String(u));
}

/** unitsNotInFleetText(status) -> '' | sentence */
export function unitsNotInFleetText(status) {
  const l = unitsNotInFleet(status);
  return l.length ? 'Listed units with no AAP fleet row: ' + l.join(', ') : '';
}

/** allUnitsConfirmText(count) -> the confirm-dialog text for the All-units switch. */
export function allUnitsConfirmText(count) {
  const n = Number.isFinite(count) ? count : 0;
  return 'Turn on All units? Autopilot will watch every down unit in the fleet: ' + n + ' unit' + (n === 1 ? '' : 's') + ' in scope right now.';
}

/** reliabilityHint(status) -> sentence about durable jobs. */
export function reliabilityHint(status) {
  const j = status && status.jobs;
  const on = !!(j && j.effective);
  return 'Durable jobs are ' + (on ? 'on' : 'off') + ' (setting settings.jobs.autopilotInvestigate.durable).';
}

/** parseUnits(text) -> string[] (one per line or comma; trimmed, uppercased, deduped). */
export function parseUnits(text) {
  const out = [];
  const seen = new Set();
  for (const part of String(text == null ? '' : text).split(/[\s,;]+/)) {
    const u = part.trim().toUpperCase();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}

/**
 * findingsSections(aiFindings, { followUpGate }?) -> the five AI-finding sections as plain strings:
 * confirmed facts, inferences, missing information, recommended actions, actions requiring approval.
 * With a follow-up gate, an AI vendor_follow_up approval action gets the superseded suffix.
 */
export function findingsSections(f, opts) {
  const o = f || {};
  const arr = (v) => (Array.isArray(v) ? v : []);
  const fg = opts && opts.followUpGate && typeof opts.followUpGate === 'object' ? opts.followUpGate : null;
  const sup = (a) => (fg && a.actionClass === 'vendor_follow_up' ? ' (superseded by Vendor follow-up: ' + gateSentence(fg.gate || 'STAGED') + ')' : '');
  const act = (a) => _str(a.action) + (a.rationale ? ' — ' + _str(a.rationale) : '') + (a.owner ? ' (owner: ' + _str(a.owner) + ')' : '') + sup(a);
  return [
    { key: 'confirmedFacts', title: 'Confirmed facts', items: arr(o.confirmedFacts).map((x) => _str(x && x.statement)) },
    {
      key: 'inferences', title: 'Evidence-based inferences',
      items: arr(o.inferences).map((x) => _str(x && x.statement) + (x && x.reasoning ? ' — ' + _str(x.reasoning) : '') + (x && Number.isFinite(x.confidence) ? ' (confidence ' + x.confidence.toFixed(2) + ')' : '')),
    },
    { key: 'missingInfo', title: 'Missing information', items: arr(o.missingInfo).map((x) => _str(x && x.item) + (x && x.whyNeeded ? ' — ' + _str(x.whyNeeded) : '')) },
    { key: 'recommendedActions', title: 'Recommended actions', items: arr(o.recommendedActions).map((x) => act(x || {})) },
    { key: 'actionsRequiringApproval', title: 'Actions requiring approval', items: arr(o.actionsRequiringApproval).map((x) => act(x || {})), badge: APPROVAL_BADGE },
  ];
}

/** reviewButtons(state) -> which review decisions apply to a case state. */
export function reviewButtons(state) {
  return {
    acknowledge: state === 'RECOMMENDATION_READY',
    accept: state === 'NEEDS_REVIEW',
    rerun: !!state && !['INVESTIGATING', 'ANALYZING', 'PAUSED', 'RESOLVED', 'QUEUED'].includes(state),
  };
}

/** codeMessage(code) -> plain sentence for an IPC error code. */
export function codeMessage(code) {
  const M = {
    UNAVAILABLE: 'Autopilot is not available in this build.',
    DISABLED: 'Autopilot is off.',
    SUPERVISOR_DISABLED: 'The worker supervisor is off.',
    NOT_RUNNING: 'Autopilot is paused or stopped.',
    CASE_BUSY: 'The case is being investigated right now; try again when the run ends.',
    BUSY: 'Autopilot is busy; try again in a moment.',
    HARNESS_ALREADY_RAN: 'The harness already ran today.',
    LOCKED_V1: 'That setting is locked in V1.',
    LOCKED_V2: 'That setting is locked in V2 (shadow mode).',
    INVALID_INPUT: 'The value is not valid.',
    INVALID_STATE: 'That action does not apply to the case right now.',
    NOT_FOUND: 'The case was not found.',
    SETTINGS_WRITE_FAILED: 'The settings could not be saved.',
    STORAGE_UNAVAILABLE: 'Local storage is unavailable.',
    // Item 9: Send to MCS Buddy.
    NO_MCS_BUDDY: 'No MCS Buddy assigned in Contact Book. Nothing was sent.',
    MULTIPLE_MCS_BUDDIES: 'Multiple MCS Buddies assigned in Contact Book. Nothing was sent.',
    SLACK_NOT_AUTHENTICATED: 'Slack is not signed in. Nothing was sent.',
    NOT_LEADER: 'This app is not the production instance. Nothing was sent.',
    SHADOW: 'Follow-ups are in shadow mode. Nothing was sent.',
    NOT_PENDING: 'The item is no longer pending.',
    SEND_FAILED: 'The Slack DM could not be sent.',
    NOT_RECORDED: 'The DM was sent, but it could not be recorded.',
    IN_FLIGHT: 'The MCS Buddy DM is already being sent.',
  };
  return M[code] || ('Error: ' + String(code || 'unknown'));
}

// ── V2 (§10.3) ──────────────────────────────────────────────────────────────

const _num = (v) => (Number.isFinite(v) ? v : 0);
const _arr = (v) => (Array.isArray(v) ? v : []);
const _obj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function _json(v) {
  if (_obj(v) || Array.isArray(v)) return v;
  if (typeof v !== 'string' || !v) return null;
  try { return JSON.parse(v); } catch (_) { return null; }
}

/** formatAge(ms) -> '3 h 5 min' / '2 d 4 h' / '—'. */
export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const m = Math.floor(ms / 60000);
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60);
  if (h < 48) return h + ' h ' + (m % 60) + ' min';
  return Math.floor(h / 24) + ' d ' + (h % 24) + ' h';
}

/** reconcile identities of a detection pass (same formulas as src/autopilot/coverage.js). */
export function reconcileDiffs(pass) {
  const p = pass || {};
  const n = (k) => Number(p[k]) || 0;
  const rowsDiff = (n('fleet_rows') - n('duplicate_rows')) - (n('invalid_rows') + n('eligible') + n('excluded_trailer')
    + n('excluded_hostler') + n('excluded_unsupported') + n('type_unknown') + n('type_conflict'));
  const downDiff = n('down_eligible') - (n('case_open') + n('below_threshold') + n('out_of_filter') + n('feature_off'));
  return { rowsDiff, downDiff };
}

/**
 * coverageTiles(coverage) -> [{ key, label, value, group, link? }]. link is { view:'units', filter } or
 * { view:'cases', filter } for the clickable tiles. [] while Autopilot is off or no coverage was read.
 */
export function coverageTiles(cov) {
  const c = cov || {};
  if (!c.ok || c.enabled === false) return [];
  const p = c.pass || {};
  const g = c.groups || {};
  const q = c.queue || {};
  const ai = c.ai || {};
  const t = (key, label, value, group, link) => ({ key, label, value: String(value), group, link: link || null });
  const pass = c.pass ? (k) => String(_num(p[k])) : () => '—';
  const out = [
    t('eligible', 'Power units monitored', pass('eligible'), 'fleet'),
    t('down_eligible', 'OOS detected', pass('down_eligible'), 'fleet'),
    t('case_open', 'Cases open', pass('case_open'), 'fleet'),
    t('detectedHeld', 'Detected, waiting for a queue slot', _num(g.detectedHeld), 'groups', { view: 'cases', filter: { group: 'queued' } }),
    t('queued', 'Queued', _num(g.queued), 'groups', { view: 'cases', filter: { group: 'queued' } }),
    t('active', 'Investigating now', _num(g.active), 'groups', { view: 'cases', filter: { group: 'reasoning' } }),
    t('scheduled', 'Scheduled re-check', _num(g.scheduled), 'groups', { view: 'cases', filter: { group: 'monitoring' } }),
    t('waiting', 'Waiting for evidence', _num(g.waiting), 'groups', { view: 'cases', filter: { group: 'waiting' } }),
    t('review', 'Needs review', _num(g.review), 'groups', { view: 'cases', filter: { group: 'review' } }),
    t('deferredAi', 'AI deferred', _num(g.deferredAi), 'groups', { view: 'cases', filter: { aiPending: true } }),
    t('paused', 'Paused', _num(g.paused), 'groups', { view: 'cases', filter: { group: 'paused' } }),
    t('failed', 'Failed', _num(g.failed), 'groups', { view: 'cases', filter: { group: 'failed' } }),
    t('excluded_trailer', 'Excluded: trailers', pass('excluded_trailer'), 'excluded', { view: 'units', filter: { eligibility: 'EXCLUDED_TRAILER' } }),
    t('excluded_hostler', 'Excluded: hostlers', pass('excluded_hostler'), 'excluded', { view: 'units', filter: { eligibility: 'EXCLUDED_HOSTLER' } }),
    t('excluded_unsupported', 'Excluded: unsupported type', pass('excluded_unsupported'), 'excluded', { view: 'units', filter: { eligibility: 'EXCLUDED_UNSUPPORTED' } }),
    t('type_unknown', 'Unknown equipment type', pass('type_unknown'), 'excluded', { view: 'units', filter: { coverage: 'type_unknown' } }),
    t('type_conflict', 'Equipment type conflict', pass('type_conflict'), 'excluded', { view: 'units', filter: { coverage: 'type_conflict' } }),
    t('below_threshold', 'Below threshold', pass('below_threshold'), 'excluded', { view: 'units', filter: { coverage: 'below_threshold' } }),
    t('out_of_filter', 'Out of filter', pass('out_of_filter'), 'excluded', { view: 'units', filter: { coverage: 'out_of_filter' } }),
    t('oldestQueued', 'Oldest queued', formatAge(q.oldestQueuedAgeMs), 'queue'),
    t('queueCoveragePct', 'Queue coverage', Number.isFinite(q.queueCoveragePct) ? q.queueCoveragePct + '%' : '—', 'queue'),
    t('processingRatePerHour', 'Processed per hour', Number.isFinite(q.processingRatePerHour) ? String(q.processingRatePerHour) : '—', 'queue'),
    t('aiToday', 'AI calls today', _num(ai.callsToday) + ' / ' + (Number.isFinite(ai.cap) ? ai.cap : '—'), 'ai'),
    t('aiLatency', 'AI p50 / p95', Number.isFinite(ai.p50Ms) ? ai.p50Ms + ' / ' + (Number.isFinite(ai.p95Ms) ? ai.p95Ms : '—') + ' ms' : '—', 'ai'),
    t('aiFailureRate', 'AI failure rate', Number.isFinite(ai.failureRate) ? Math.round(ai.failureRate * 100) + '%' : '—', 'ai'),
    t('notYetAi', 'Not yet AI-investigated', _num(ai.notYetAi), 'ai', { view: 'cases', filter: { aiPending: true } }),
    t('noAiConclusion', 'No AI-supported conclusion', _num(ai.noAiConclusion), 'ai'),
  ];
  return out;
}

/** sourceRows(coverage, auth) -> per-source availability rows (base-pack and tool live calls, 24 h). */
export function sourceRows(cov, auth) {
  const s = (cov && _obj(cov.sources)) ? cov.sources : {};
  const a = _obj(auth) ? auth : {};
  return Object.keys(s).sort().map((k) => {
    const v = s[k] || {};
    const st = a[k];
    return {
      source: k,
      ok: String(_num(v.ok)), not_warm: String(_num(v.not_warm)), auth: String(_num(v.auth)),
      cache_only: String(_num(v.cache_only)), rate_limited: String(_num(v.rate_limited)),
      authState: st == null ? '' : (typeof st === 'object' ? (st.actionNeeded ? 'sign-in needed' : _str(st.state)) : _str(st)),
    };
  });
}

/** reconcileBanner(coverage) -> null | { tone:'bad', text } when the latest pass does not reconcile. */
export function reconcileBanner(cov) {
  if (!cov || !cov.ok || cov.reconcileOk !== false) return null;
  const d = reconcileDiffs(cov.pass);
  return {
    tone: 'bad',
    text: 'Coverage does not reconcile: fleet rows differ from the classified units by ' + d.rowsDiff
      + ', and down power units differ from the coverage buckets by ' + d.downDiff + '.',
    rowsDiff: d.rowsDiff, downDiff: d.downDiff,
  };
}

/** scopeBanner(coverage) -> null | { tone:'warn', text } when authorized scope tokens match no synced unit (FR-1.10). */
export function scopeBanner(cov) {
  const l = cov && cov.ok && cov.pass ? _arr(cov.pass.tokensWithoutRows).map((x) => String(x)) : [];
  return l.length ? { tone: 'warn', text: 'Authorized scope tokens with no synced units: ' + l.join(', ') } : null;
}

export const CASE_GROUPS = Object.freeze([
  ['queued', 'Queued'], ['reasoning', 'Investigating'], ['monitoring', 'Monitoring'], ['waiting', 'Waiting for evidence'],
  ['review', 'Needs review'], ['resolved', 'Resolved'], ['paused', 'Paused'], ['failed', 'Failed'],
]);
export const TIERS = Object.freeze([['simple', 'Simple'], ['standard', 'Standard'], ['complex', 'Complex']]);
export const SORTS = Object.freeze([['priority', 'Priority'], ['downtime', 'Downtime'], ['queued', 'Time queued'], ['updated', 'Last updated']]);
// classify.STAGES ∪ classify.CANONICAL_STATUSES (the autopilot:cases phase enum).
export const PHASES = Object.freeze(['arrival', 'diagnosis', 'approval', 'repair', 'ready', 'none', 'available', 'down', 'in_repair',
  'awaiting_parts', 'awaiting_estimate_approval', 'awaiting_vendor', 'ready_for_pickup', 'in_transit', 'decommissioned', 'unknown']);
export const UNIT_COVERAGES = Object.freeze(['case_open', 'below_threshold', 'not_down', 'out_of_filter', 'feature_off', 'excluded', 'type_unknown', 'type_conflict', 'invalid']);
export const ELIGIBILITY_CLASSES = Object.freeze(['POWER_ELIGIBLE', 'EXCLUDED_TRAILER', 'EXCLUDED_HOSTLER', 'EXCLUDED_UNSUPPORTED', 'TYPE_UNKNOWN', 'TYPE_CONFLICT', 'INVALID_ROW']);

const CODE_RE = /^[A-Z0-9]{2,10}$/;
function _groupKeys(o) {
  return Object.keys(_obj(o) ? o : {}).map((k) => String(k).trim().toUpperCase()).filter((k) => CODE_RE.test(k)).sort();
}

/** filterModel(coverage) -> dropdown values; domicile and SCAC come from the latest pass groups (no free typing). */
export function filterModel(cov) {
  const p = (cov && cov.pass) || {};
  return {
    domicileOptions: _groupKeys(p.by_domicile),
    scacOptions: _groupKeys(p.by_operator),
    groups: CASE_GROUPS, tiers: TIERS, sorts: SORTS, phases: PHASES,
  };
}

/** casesQuery(uiFilter, { limit, offset }) -> the autopilot:cases filter (empty values dropped, numbers parsed). */
export function casesQuery(f, page) {
  const u = f || {};
  const out = {};
  for (const k of ['state', 'reason', 'domicile', 'q', 'carrier', 'scac', 'vendor', 'phase', 'group', 'tier', 'sort']) {
    const v = u[k] == null ? '' : String(u[k]).trim();
    if (v) out[k] = v;
  }
  if (out.state && out.group) delete out.group;   // state wins; the IPC rejects both together
  for (const k of ['downtimeMin', 'downtimeMax']) {
    const v = u[k] === '' || u[k] == null ? NaN : Number(u[k]);
    if (Number.isFinite(v)) out[k] = v;
  }
  const pm = u.priorityMin === '' || u.priorityMin == null ? NaN : Number(u.priorityMin);
  if (Number.isInteger(pm)) out.priorityMin = pm;
  if (u.aiPending === true) out.aiPending = true;
  if (page && Number.isInteger(page.limit)) out.limit = page.limit;
  if (page && Number.isInteger(page.offset)) out.offset = page.offset;
  return out;
}

/** unitRow(ap_unit row) -> the units-table row model. */
export function unitRow(u) {
  const k = u || {};
  return {
    unit: _str(k.unit_id), eligibility: _str(k.eligibility), equipmentClass: _str(k.equipment_class),
    coverage: _str(k.coverage), domicile: _str(k.domicile), operator: _str(k.operator), owner: _str(k.owner),
    caseId: _str(k.case_id), reason: _str(k.reason), exclusionCode: _str(k.exclusion_code),
    down: k.is_down ? 'down' : '',
  };
}

const STEP_TONES = Object.freeze({
  ok: 'ok', empty: 'ok', final: 'ok', reused: 'mute', skipped: 'mute', pending: 'busy', interrupted: 'busy',
  unavailable: 'warn', auth_required: 'warn', stopped: 'warn', timeout: 'bad', invalid: 'bad', invalid_args: 'bad', denied: 'bad', error: 'bad',
});
const STRUCT_MAX = 80;
const ROW_KINDS = Object.freeze({ model: 'AI turn', final: 'Final answer', stop: 'Stopped' });

function _chip(id, findingsById) {
  const f = findingsById && findingsById[id];
  if (!f) return { evidenceId: _str(id), source: '', untrusted: false };
  const untrusted = f.trust === 'untrusted_text';
  const text = _str(f.value_text);
  return untrusted
    ? { evidenceId: _str(id), source: _str(f.source), untrusted: true, collapsed: _str(f.source) + ' · ' + text.length + ' chars', text }
    : { evidenceId: _str(id), source: _str(f.source), untrusted: false, value: _str(f.field) + ': ' + text.slice(0, STRUCT_MAX) };
}

/**
 * traceRows(steps, findingsById, final?) -> trace panel rows (pure, §10.3, AC-28).
 * steps: autopilot:case `steps` (the 17 listed columns only). Rows never carry a prompt or model
 * text field: a model step shows its decision and tool count, a tool step its why, status,
 * counts, newest observed time, short structured values and evidence chips. Untrusted evidence
 * text is collapsed to source + length; the view sets it with textContent only on expand.
 * final (optional): { case, output, memory } adds 'start', 'final' and 'uncertain' rows.
 */
export function traceRows(steps, findingsById, final) {
  const rows = [];
  const fx = final || {};
  const byId = _obj(findingsById) ? findingsById : {};
  if (fx.case) {
    const c = fx.case;
    rows.push({ kind: 'start', label: 'Started with', text: 'Unit ' + _str(c.unit_id) + ' · ' + stateBadge(c.state).label + ' · ' + Object.keys(byId).length + ' evidence items' });
  }
  for (const s of _arr(steps)) {
    if (!s) continue;
    const sum = _json(s.summary_json) || {};
    const status = _str(s.status);
    const tone = STEP_TONES[status] || 'mute';
    const kind = _str(s.kind);
    const r = {
      kind, stepId: _str(s.step_id), runId: _str(s.run_id), seq: Number.isFinite(s.seq) ? s.seq : null,
      turn: Number.isFinite(s.turn) ? String(s.turn) : '',
      label: kind === 'tool' ? _str(s.tool) : (ROW_KINDS[kind] || kind),
      why: kind === 'tool' ? _str(s.why).slice(0, 200) : '',
      status: { label: status + (s.code ? ' · ' + _str(s.code) : ''), className: 'ap-badge ap-badge--' + tone },
      summary: '', values: [], chips: [], marker: '',
      ms: Number.isFinite(s.ms) ? s.ms + ' ms' : '',
    };
    if (kind === 'model') {
      r.summary = (sum.decision ? 'decision: ' + _str(sum.decision) : '') + (Number.isFinite(sum.tools) ? ' · ' + sum.tools + ' tool request' + (sum.tools === 1 ? '' : 's') : '');
      r.marker = s.ai_lane ? 'lane ' + _str(s.ai_lane) : '';
      if (Number.isFinite(s.ai_latency_ms)) r.ms = s.ai_latency_ms + ' ms';
    } else if (kind === 'tool') {
      const n = Number.isFinite(sum.count) ? sum.count : 0;
      r.summary = n + ' item' + (n === 1 ? '' : 's') + (Number.isFinite(sum.newestObservedAt) ? ' · newest ' + formatTime(sum.newestObservedAt) : '');
      r.values = _arr(sum.structured).slice(0, 8).map((x) => (_str(x && x.field) + ': ' + _str(x && x.value)).slice(0, STRUCT_MAX));
      r.chips = _arr(sum.evidenceIds).slice(0, 40).map((id) => _chip(id, byId));
      r.marker = s.reused_step_id || status === 'reused' ? 'reused' : (s.live ? 'live' : (sum.cacheServed ? 'cached (source unavailable)' : 'cached'));
    }
    rows.push(r);
  }
  const out = fx.output;
  if (_obj(out)) {
    const sec = findingsSections(out);
    rows.push({
      kind: 'final', label: 'Conclusion', text: _str(out.summary).slice(0, 400),
      sections: sec.filter((x) => x.key !== 'missingInfo'),
      nextReview: Number.isFinite(out.nextReviewInHours) ? 'Next review in ' + out.nextReviewInHours + ' h' : '',
    });
  }
  const mem = _obj(fx.memory) ? fx.memory : {};
  const uncertain = [];
  for (const m of _arr(out && out.missingInfo)) uncertain.push('Missing: ' + _str(m && m.item));
  for (const q of _arr(mem.openQuestions)) uncertain.push('Open question: ' + _str(q && q.question));
  for (const c of _arr(out && out.conflicts)) uncertain.push('Conflict: ' + _str(c && (c.field || c.group)) + (c && c.note ? ' — ' + _str(c.note) : ''));
  if (uncertain.length) rows.push({ kind: 'uncertain', label: 'Uncertain', items: uncertain });
  return rows;
}

/** deepButton(case, status) -> { disabled, hint } (§10.3). */
export function deepButton(c, status) {
  const st = c && c.state;
  if (!status || status.runState !== 'running') return { disabled: true, hint: 'Autopilot is ' + String((status && status.runState) || 'not running') + '.' };
  if (['RESOLVED', 'PAUSED', 'INVESTIGATING', 'ANALYZING'].includes(st)) return { disabled: true, hint: 'Not available while the case is ' + stateBadge(st).label.toLowerCase() + '.' };
  return { disabled: false, hint: '' };
}

/** recordRows(record) -> [label, value] pairs of the structured findings record (FR-14.1). */
export function recordRows(rec) {
  const r = _obj(rec) ? rec : {};
  const v = (x) => (x == null || x === '' ? '—' : _str(x));
  return [
    ['Operator', v(r.operator)], ['Owner', v(r.owner)], ['Domicile', v(r.domicile)], ['OOS status', v(r.oos_status)],
    ['Days down', Number.isFinite(r.days_down) ? String(Math.floor(r.days_down)) : '—'], ['Repair phase', v(r.repair_phase)],
    ['Root cause', v(r.root_cause)], ['Blocker', v(r.blocker)], ['Responsible party', v(r.responsible_party)],
    ['Last verified update', Number.isFinite(r.last_verified_update_at) ? formatTime(r.last_verified_update_at) + (r.last_verified_update_source ? ' (' + _str(r.last_verified_update_source) + ')' : '') : '—'],
    ['Parts ETA', v(r.parts_eta)], ['Repair ETA', v(r.repair_eta)],
    ['Confidence', Number.isFinite(r.confidence) ? r.confidence.toFixed(2) : '—'], ['AI status', v(r.ai_status)],
    ['Investigated', formatTime(r.investigated_at)],
  ];
}

/** proposalRows(proposals) -> timeline proposal rows, each with the not-published badge. */
export function proposalRows(list) {
  return _arr(list).map((p) => ({
    date: _str(p && (p.event_date || (Number.isFinite(p.event_at) ? formatTime(p.event_at) : ''))),
    kind: _str(p && p.kind), source: _str(p && p.source), description: _str(p && p.description), badge: PROPOSAL_BADGE,
  }));
}

export const FILTER_LIST_KEYS = Object.freeze([['domiciles', 'Domiciles'], ['carriers', 'Carriers'], ['scacs', 'SCACs'], ['vendors', 'Vendors'], ['units', 'Units']]);

/** parseList(text, upper) -> trimmed, deduped entries (comma, semicolon or newline separated). */
export function parseList(text, upper) {
  const out = [];
  const seen = new Set();
  for (const part of String(text == null ? '' : text).split(/[,;\n]+/)) {
    const v = upper ? part.trim().toUpperCase() : part.trim();
    const k = v.toLowerCase();
    if (!v || seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

/** scopeFilterPatch({ domiciles, carriers, scacs, vendors, units } as text) -> { scope: { filter } } */
export function scopeFilterPatch(texts) {
  const t = texts || {};
  return { scope: { filter: {
    domiciles: parseList(t.domiciles, true), carriers: parseList(t.carriers, false), scacs: parseList(t.scacs, true),
    vendors: parseList(t.vendors, false), units: parseUnits(t.units),
  } } };
}

// ── Vendor follow-up (off-site follow-up loop, design §B13) ─────────────────

export const FOLLOW_UP_BLOCK_TITLE = 'Vendor follow-up (requires approval — not executed by Autopilot)';
export const FOLLOW_UP_SHADOW_LABEL = 'Shadow — would stage';
export const FOLLOW_UP_PROPOSAL_LABEL = 'Proposal — no Relay Garage work order; copy it into the vendor\'s portal or call';
export const FOLLOW_UP_NOT_EVALUATED = 'Not evaluated since restart';

// Follow-up gate codes (src/autopilot/offsite-followup.js GATES) -> plain sentences. STAGED: no gate, an item is staged.
export const GATE_SENTENCES = Object.freeze({
  NOT_OFFSITE: 'the unit is not at an off-site vendor',
  NO_EPISODE_EVIDENCE: 'there is no off-site evidence for the current work request yet',
  WE_OWE_REPLY: 'the dealer is waiting on a reply from us',
  WE_OWE_DECISION: 'the dealer is waiting on a decision from us',
  WE_OWE_APPROVAL: 'the estimate is waiting on our approval',
  REPAIR_COMPLETE: 'the repair is reported complete',
  RECORD_READY_UNVERIFIED: 'the record says ready, but no dealer or AAP evidence confirms it',
  NO_REPLY_REF: 'the unit has no Decisiv case to reply to',
  DEALER_FRESH: 'the dealer updated recently',
  FAR_ETR_QUIET: 'the ETR is still ahead and the last dealer update is recent',
  COMMITMENT_PENDING: 'the dealer said they would update by a set time',
  DUPLICATE_PENDING: 'the same request is already waiting for approval',
  DISMISSED: 'the same request was dismissed and nothing new came in',
  ANSWERED: 'the dealer already answered these asks',
  OUR_NOTE_COOLDOWN: 'we asked the dealer recently',
  NOTHING_DUE: 'nothing needs to be asked right now',
  NO_NEW_OFFSITE_FACTS: 'there are no new off-site facts for Relay',
  RELAY_CURRENT: 'Relay already has the latest off-site facts',
  AWAITING_TOW: 'the unit is waiting on the tow to the dealer',
  TOW_WO: 'only a tow work order is open; Autopilot watches the tow',
  OUT_OF_SCOPE_1P: 'the 1P vendor reported the repair out of scope, so no ETR or status ask goes to it',
  STAGED: 'a Vendor follow-up item is staged below',
});

/** gateSentence(code) -> plain sentence for a follow-up gate code. */
export function gateSentence(code) {
  return GATE_SENTENCES[code] || ('follow-up gate ' + String(code == null ? 'none' : code));
}

export const FU_ACTION_LABELS = Object.freeze({
  updateRequest: 'Dealer request (Decisiv reply)',
  offsiteUpdate: 'Offsite Update (Relay comment)',
  updateRequestRelay: 'Update request (Relay comment)',
  dealerQuestion: 'Dealer question (Just Me DM)',
  completeFlag: 'Repair complete',
  proposalText: 'Proposal text',
  dtnaUpdateRequest: 'Dealer request (Post to DTNA)',
  arrivalOffsiteUpdate: 'Arrival update (Relay comment)',
  arrivalDealerNote: 'Arrival note (Decisiv reply)',
  decisionNeeded: 'Decision needed (internal)',
  towCheck: 'Tow check',
  arrivalRequest: 'Arrival request (diagnosis ETA)',
  mcsBuddyEscalation: 'Out of scope (MCS Buddy DM)',
  mcsHveEscalation: 'MCS High Value Estimate escalation',
});
const FU_DISMISSABLE = Object.freeze(['offsiteUpdate', 'updateRequest', 'updateRequestRelay', 'dealerQuestion', 'proposalText', 'dtnaUpdateRequest',
  'arrivalOffsiteUpdate', 'arrivalDealerNote', 'decisionNeeded', 'towCheck', 'arrivalRequest', 'mcsBuddyEscalation', 'mcsHveEscalation']);
// towCheck: an internal card at the nudge; a vendor-visible Relay comment on the tow WR once it escalates (breach).
function _towBreach(r) { return !!r && r.action === 'towCheck' && _obj(r.ref) && r.ref.refMode === 'relay'; }
// arrivalRequest (item 7): the channel routeOf picked ('dealer' Decisiv, 'dtna', 'relay', 'proposal'), else null.
function _arrMode(r) {
  const m = !!r && r.action === 'arrivalRequest' && _obj(r.ref) ? _str(r.ref.refMode) : '';
  return ['dealer', 'dtna', 'relay', 'proposal'].includes(m) ? m : null;
}
const FU_STATUS_ORDER = Object.freeze({ pending: 0, shadow: 1, watching: 2 });

function _md(v) {
  let d = null;
  if (Number.isFinite(v)) d = new Date(v);
  else {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(_str(v));
    if (m) d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  if (!d || !Number.isFinite(d.getTime())) return '';
  return String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0');
}
function _dayMd(ms) {
  if (!Number.isFinite(ms)) return '';
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(ms).getDay()] + ' ' + _md(ms);
}

/**
 * followUpItems(followUps) -> display models, pending first (then shadow, watching, the rest; stable).
 * preview: null | 'dealer' | 'relay' | 'proposal' | 'dtna' (the refMode the view renders the text with).
 */
export function followUpItems(list) {
  const rows = _arr(list).filter(_obj).map((r, i) => ({ r, i }));
  rows.sort((a, b) => ((FU_STATUS_ORDER[a.r.status] ?? 9) - (FU_STATUS_ORDER[b.r.status] ?? 9)) || (a.i - b.i));
  return rows.map(({ r }) => {
    const action = _str(r.action);
    const status = _str(r.status);
    const pending = status === 'pending';
    const why = _arr(r.why).map((w) => _str(w)).filter(Boolean);
    const ai = r.judge_decision ? 'AI: ' + _str(r.judge_decision) + (r.judge_reason ? ' — ' + _str(r.judge_reason) : '') : '';
    return {
      id: _str(r.followup_id), unit: _str(r.unit_id), caseId: _str(r.case_id), action, template: _str(r.template), status,
      title: (FU_ACTION_LABELS[action] || action) + (r.template && action !== 'arrivalDealerNote' && !/^(OFFSITE_UPDATE|JUSTME_QUESTION|COMPLETE_FLAG|TOW_CHECK|ARRIVAL_DIAG_ETA|MCS_OUT_OF_SCOPE|MCS_HIGH_VALUE_ESTIMATE)$/.test(r.template)
        ? ' — ' + _str(r.template).replace(/_/g, ' ') : ''),
      why, ai,
      shadow: status === 'shadow',
      label: status === 'shadow' ? FOLLOW_UP_SHADOW_LABEL : (action === 'proposalText' || _arrMode(r) === 'proposal' ? FOLLOW_UP_PROPOSAL_LABEL : ''),
      preview: _arrMode(r) || (action === 'updateRequest' || action === 'arrivalDealerNote' ? 'dealer' : (action === 'updateRequestRelay' || _towBreach(r) ? 'relay'
        : (action === 'proposalText' ? 'proposal' : (action === 'dtnaUpdateRequest' ? 'dtna' : null)))),
      buttons: {
        decisiv: pending && (action === 'updateRequest' || action === 'arrivalDealerNote' || _arrMode(r) === 'dealer'),
        dtna: pending && (action === 'dtnaUpdateRequest' || _arrMode(r) === 'dtna'),
        relay: pending && (action === 'offsiteUpdate' || action === 'arrivalOffsiteUpdate' || action === 'updateRequestRelay' || _towBreach(r) || _arrMode(r) === 'relay'),
        dismiss: pending && FU_DISMISSABLE.includes(action),
        // Item 9: the one Slack DM to the Contact Book MCS Buddy, sent only on this button.
        mcs: pending && (action === 'mcsBuddyEscalation' || action === 'mcsHveEscalation'),
        // MCS HVE: opens the escalation modal (pre-targeted, drafted); the Slack DM follows a successful send.
        escalate: pending && action === 'mcsHveEscalation',
      },
      item: r,
    };
  });
}

/** watchLine(followUpGate, facts?) -> '⏳ Waiting: …' / '👀 Watching: …' / ''. */
export function watchLine(gate, facts) {
  const w = gate && _obj(gate.watch) ? gate.watch : null;
  if (!w) return '';
  if (w.reason === 'COMMITMENT_PENDING') {
    return '⏳ Waiting: dealer said they would update' + (Number.isFinite(w.revisitAt) ? ' ' + _dayMd(w.revisitAt) : '');
  }
  const etr = _md(facts && facts.etr);
  const parts = [etr ? 'ETR ' + etr : '', Number.isFinite(w.revisitAt) ? 'next check ' + _md(w.revisitAt) : ''].filter(Boolean);
  return '👀 Watching: ' + (parts.length ? parts.join(', ') : gateSentence(w.reason));
}

/** completeFlagText(item) -> '✅ REPAIR COMPLETE PER <DEALER|AAP> <MM/DD> · ⚠ AAP STILL UNAVAILABLE, FLIP TO ACTIVE'. */
export function completeFlagText(item) {
  const f = item && _obj(item.facts) ? item.facts : {};
  const md = _md(f.readyAt);
  return '✅ REPAIR COMPLETE PER ' + (f.readySource === 'aap' ? 'AAP' : 'DEALER') + (md ? ' ' + md : '') + ' · ⚠ AAP STILL UNAVAILABLE, FLIP TO ACTIVE';
}

/** groupCasesForList(items) -> the loaded page with follow-up-pending cases first (stable within each group). */
export function groupCasesForList(items) {
  const l = _arr(items);
  return l.filter((c) => c && c.followUpPending).concat(l.filter((c) => !(c && c.followUpPending)));
}

/** followUpStatusLine(status) -> 'Follow-up: <n> down units evaluated · <m> pending without a case' or ''. */
export function followUpStatusLine(status) {
  const f = status && _obj(status.followUp) ? status.followUp : null;
  if (!f) return '';
  if (f.enabled === false) return 'Follow-up: off';
  return 'Follow-up: ' + _num(f.downEvaluated) + ' down units evaluated · ' + _num(f.pendingNoCase) + ' pending without a case';
}

/** followUpModesText(status) -> read-only 'Follow-up modes: offsiteUpdate approval · …' or ''. */
export function followUpModesText(status) {
  const c = status && _obj(status.config) && _obj(status.config.followUp) ? status.config.followUp : null;
  if (!c || !_obj(c.actions)) return '';
  const modes = Object.keys(c.actions).map((k) => k + ' ' + _str(_obj(c.actions[k]) ? c.actions[k].mode : c.actions[k]));
  return 'Follow-up modes: ' + modes.join(' · ') + (c.shadow ? ' (global shadow on)' : '');
}

// ── Part C: the Fleet Autopilot board (header, KPI tiles, tabs, cards, ⚙ drawer) ──

export const TABS = Object.freeze([['needs', 'Needs You'], ['staged', 'Staged'], ['watching', 'Watching'], ['activity', 'Activity']]);
export const STAGED_ACTIONS = Object.freeze(['updateRequest', 'dtnaUpdateRequest', 'updateRequestRelay', 'offsiteUpdate', 'proposalText',
  'arrivalOffsiteUpdate', 'arrivalDealerNote', 'towCheck', 'arrivalRequest', 'mcsBuddyEscalation', 'mcsHveEscalation']);
export const CARD_KINDS = Object.freeze({
  dealerQuestion: { key: 'question', tag: '❓ Dealer asked us' },
  updateRequest: { key: 'update', tag: '📨 Update request' },
  updateRequestRelay: { key: 'update', tag: '📨 Update request' },
  dtnaUpdateRequest: { key: 'update', tag: '📨 Update request' },
  completeFlag: { key: 'release', tag: '✅ Release/Pickup' },
  offsiteUpdate: { key: 'relay', tag: '📝 Relay update' },
  proposalText: { key: 'proposal', tag: '📋 Proposal' },
  arrivalOffsiteUpdate: { key: 'relay', tag: '📍 Arrival update' },
  arrivalDealerNote: { key: 'update', tag: '📍 Arrival note' },
  decisionNeeded: { key: 'question', tag: '🧭 Decision needed (internal)' },
  towCheck: { key: 'relay', tag: '🚚 Tow check' },
  arrivalRequest: { key: 'update', tag: '📍 Arrival request' },
  mcsBuddyEscalation: { key: 'question', tag: '🔧 Out of scope → MCS Buddy' },
  mcsHveEscalation: { key: 'update', tag: '⚠ MCS HVE escalation' },
});
export const AUTO_LOCKED_TITLE = 'Auto-send not enabled yet';
export const STAGE_ORDER = Object.freeze(['CHECKED IN', 'IN DIAGNOSIS', 'AWAITING APPROVAL', 'IN REPAIR', 'READY']);
export const STAGE_UNKNOWN = 'Stage unknown';
export const SUB_FILTERS = Object.freeze({
  dealer: 'Waiting on dealer', parts: 'Waiting on parts', ready: 'Ready / Release', sent: 'Sent today',
});
const WE_OWE = new Set(['WE_OWE_REPLY', 'WE_OWE_DECISION', 'WE_OWE_APPROVAL']);
// Needs You question cards: a real dealer question, or a canonical-only decision (internal, never DM'd).
const QUESTION_ACTIONS = new Set(['dealerQuestion', 'decisionNeeded']);
// dmPreviewText: "<dealer> asked" only when an off-site party wrote the question (twin of followup_assist).
const DM_ASKED_SIDES = new Set(['dealer', 'oem', 'vendor']);
const OPEN_CARD = new Set(['pending', 'shadow']);
const HOUR_MS = 3600000;
const PARTS_TEXT = Object.freeze({ ordered: 'Parts ordered', backorder: 'Parts on backorder', arrived: 'Parts arrived', unconfirmed: 'Parts status unconfirmed' });
const _cap = (s) => { const t = _str(s).trim(); return t ? t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? '' : '.') : ''; };
const _https = (u) => (/^https:\/\/[^\s]+$/i.test(_str(u)) ? _str(u) : '');
const _pad2 = (n) => String(n).padStart(2, '0');
function _fuCfg(status) { return status && _obj(status.config) && _obj(status.config.followUp) ? status.config.followUp : {}; }

/** modePill(status) -> { label, tone, className }: Off / Shadow / Approval (+ ' · Paused'). */
export function modePill(status) {
  const s = status || {};
  const fu = _obj(s.config) && _obj(s.config.followUp) ? s.config.followUp : null;
  let label = 'Approval';
  let tone = 'ok';
  if (s.ok === false) { label = 'Unavailable'; tone = 'mute'; }
  else if (!s.enabled || !fu || fu.enabled === false) { label = 'Off'; tone = 'mute'; }
  else if (fu.shadow) { label = 'Shadow'; tone = 'info'; }
  if (s.enabled && s.runState === 'paused') { label += ' · Paused'; tone = 'warn'; }
  return { label, tone, className: 'ap-pill ap-pill--' + tone };
}

/** modeBannerText(status) -> the info-banner sentence matching modePill (Shadow / Approval / Off). */
export function modeBannerText(status) {
  const s = status || {};
  const fu = _obj(s.config) && _obj(s.config.followUp) ? s.config.followUp : null;
  if (s.ok === false) return SHADOW_TEXT;               // status unavailable: keep the safe, generic sentence
  if (!s.enabled || !fu || fu.enabled === false) return OFF_TEXT;
  return fu.shadow ? 'Shadow mode: drafts are recorded only, nothing is staged or sent.' : APPROVAL_TEXT;
}

/** shortTime(ms, now) -> 'HH:MM' today, 'MM/DD HH:MM' otherwise, '—' without a time. */
export function shortTime(ms, now) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const n = new Date(Number.isFinite(now) ? now : Date.now());
  const hm = _pad2(d.getHours()) + ':' + _pad2(d.getMinutes());
  return d.toDateString() === n.toDateString() ? hm : _md(ms) + ' ' + hm;
}

function _boardOk(b) { return !!(b && b.ok !== false && b.enabled !== false); }
function _offsiteGates(b) { return _boardOk(b) ? _arr(b.gates).filter((g) => _obj(g) && g.gate !== 'NOT_OFFSITE') : []; }
function _sum(g) { return g && _obj(g.summary) ? g.summary : null; }
function _waitParts(s) { return !!s && (s.partsStatus === 'ordered' || s.partsStatus === 'backorder' || s.partsDelay === true); }
function _stale(s, now, staleHours) { return !Number.isFinite(s.lastDealerUpdateAt) || now - s.lastDealerUpdateAt > (staleHours || 24) * HOUR_MS; }

/** headerMeta(status, board, now) -> { lastRun, nextRun, watched } display strings. */
export function headerMeta(status, board, now) {
  const s = status || {};
  const w = _obj(s.worker) ? s.worker : null;
  const fu = _obj(s.followUp) ? s.followUp : {};
  const down = Number.isFinite(fu.downEvaluated) ? fu.downEvaluated : null;
  const off = _boardOk(board) ? _offsiteGates(board).length : null;
  return {
    lastRun: s.lastTick && Number.isFinite(s.lastTick.at) ? shortTime(s.lastTick.at, now) : '—',
    nextRun: w && Number.isFinite(w.nextRunAt) ? shortTime(w.nextRunAt, now) : '—',
    watched: (down == null ? '—' : down) + ' down / ' + (off == null ? '—' : off) + ' off-site',
  };
}

function _byStagedDesc(a, b) { return (Number(b.staged_at) || 0) - (Number(a.staged_at) || 0); }

/**
 * needsYouEntries(board) -> [{ row, gate }]: units whose gate says we owe the dealer (the unit's latest
 * dealerQuestion row, else a gate-only card), open dealerQuestion rows, then open completeFlag rows.
 */
export function needsYouEntries(board) {
  if (!_boardOk(board)) return [];
  const items = _arr(board.items).filter(_obj);
  const all = items.concat(_arr(board.recent).filter(_obj));
  const gateBy = new Map(_arr(board.gates).filter(_obj).map((g) => [_str(g.unit), g]));
  const out = [];
  const seen = new Set();
  const latestQ = (u) => all.filter((r) => r.unit_id === u && QUESTION_ACTIONS.has(r.action)).sort(_byStagedDesc)[0] || null;
  for (const g of _arr(board.gates)) {
    if (!_obj(g) || !WE_OWE.has(g.gate)) continue;
    const u = _str(g.unit);
    seen.add(u);
    out.push({ row: latestQ(u), gate: g });
  }
  for (const r of items) {
    if (!QUESTION_ACTIONS.has(r.action) || !OPEN_CARD.has(r.status) || seen.has(r.unit_id)) continue;
    seen.add(r.unit_id);
    out.push({ row: r, gate: gateBy.get(r.unit_id) || null });
  }
  for (const r of items) if (r.action === 'completeFlag' && OPEN_CARD.has(r.status)) out.push({ row: r, gate: gateBy.get(r.unit_id) || null });
  return out;
}

/** stagedEntries(board) -> [{ row, gate }] open (pending, shadow) staged rows; pending first, then most days down. */
export function stagedEntries(board) {
  if (!_boardOk(board)) return [];
  const gateBy = new Map(_arr(board.gates).filter(_obj).map((g) => [_str(g.unit), g]));
  const dd = (r) => (_obj(r.facts) && Number.isFinite(r.facts.downtimeDays) ? r.facts.downtimeDays : -1);
  return _arr(board.items).filter((r) => _obj(r) && STAGED_ACTIONS.includes(r.action) && OPEN_CARD.has(r.status))
    .sort((a, b) => ((a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1)) || (dd(b) - dd(a)))
    .map((r) => ({ row: r, gate: gateBy.get(r.unit_id) || null }));
}

/** watchMatches(gate, sub, now, staleHours) -> whether a Watching row passes the tile sub-filter. */
export function watchMatches(g, sub, now, staleHours) {
  const s = _sum(g);
  if (!sub) return true;
  if (!s) return false;
  if (sub === 'parts') return _waitParts(s);
  if (sub === 'ready') return s.stage === 'ready';
  if (sub === 'dealer') return s.stage !== 'ready' && !_waitParts(s);
  return true;
}

/** kpiTiles(board, status, now) -> [{ key, label, value, sub, tone, link:{ tab, sub? } }]; '—' while the board is unavailable. */
export function kpiTiles(board, status, now) {
  const t = Number.isFinite(now) ? now : Date.now();
  const staleH = _fuCfg(status).staleHours;
  const ok = _boardOk(board);
  const v = (n) => (ok ? String(n) : '—');
  const gates = _offsiteGates(board);
  const needs = needsYouEntries(board);
  const staged = stagedEntries(board);
  const pending = staged.filter((e) => e.row.status === 'pending').length;
  const dealer = gates.filter((g) => watchMatches(g, 'dealer', t, staleH));
  const stale = dealer.filter((g) => _stale(_sum(g), t, staleH)).length;
  const missed = dealer.filter((g) => _sum(g).etrMissed === true).length;
  const parts = gates.filter((g) => watchMatches(g, 'parts', t, staleH));
  const noEta = parts.filter((g) => !_sum(g).partsEta).length;
  const flags = new Set(_arr(ok ? board.items : []).filter((r) => _obj(r) && r.action === 'completeFlag' && OPEN_CARD.has(r.status)).map((r) => r.unit_id));
  const ready = new Set(gates.filter((g) => watchMatches(g, 'ready', t, staleH)).map((g) => _str(g.unit)).concat([...flags]));
  const off = board && board.enabled === false;
  const sub = (s) => (ok ? s : (off ? 'Follow-ups off' : 'Unavailable'));
  return [
    { key: 'needs', label: 'Needs You', value: v(needs.length), sub: sub('dealer questions and releases'), tone: 'red', link: { tab: 'needs' } },
    { key: 'staged', label: 'Staged for approval', value: v(staged.length), sub: sub(pending + ' ready to approve'), tone: 'acc', link: { tab: 'staged' } },
    { key: 'dealer', label: 'Waiting on dealer', value: v(dealer.length), sub: sub(stale + ' stale · ' + missed + ' ETR missed'), tone: 'org', link: { tab: 'watching', sub: 'dealer' } },
    { key: 'parts', label: 'Waiting on parts', value: v(parts.length), sub: sub(noEta + ' with no ETA'), tone: 'ylw', link: { tab: 'watching', sub: 'parts' } },
    { key: 'ready', label: 'Ready / Release', value: v(ready.size), sub: sub(flags.size + ' still Unavailable in AAP'), tone: 'grn', link: { tab: 'watching', sub: 'ready' } },
    { key: 'sent', label: 'Sent today', value: v(Number.isFinite(board && board.sentToday) ? board.sentToday : 0), sub: sub('posted or sent as DM'), tone: 'pur', link: { tab: 'activity', sub: 'sent' } },
  ];
}

/** matchesQuery(text, q) -> case-insensitive substring match; an empty q matches everything. */
export function matchesQuery(text, q) {
  const n = _str(q).trim().toLowerCase();
  return !n || _str(text).toLowerCase().includes(n);
}

function _dealerText(f) {
  const loc = [_str(f.dealerCity), _str(f.dealerState)].filter(Boolean).join(', ');
  return _str(f.dealerName) ? _str(f.dealerName) + (loc ? ' (' + loc + ')' : '') : 'Dealer unknown';
}
function _daysDown(f) { return Number.isFinite(f.downtimeDays) ? Math.floor(f.downtimeDays) + ' days down' : ''; }
function _etrText(f) { const e = _md(f.etr); return e ? 'ETR ' + e + (f.etrMissed ? ' (missed)' : '') : 'No ETR'; }
function _partsText(f) {
  const p = PARTS_TEXT[f.partsStatus] || (f.partsDelay ? 'Parts delay' : '');
  if (!p) return '';
  const eta = _md(f.partsEta);
  return p + (f.partsStatus === 'ordered' || f.partsStatus === 'backorder' || f.partsDelay ? (eta ? ' · ETA ' + eta : ' · no ETA') : '');
}

/**
 * watchGroups(board, { sub, q, now, staleHours }) -> [{ label, rows }] every tracked off-site unit grouped by
 * stage (CHECKED IN → READY, then Stage unknown). A row: { unit, dealer, component, daysDown, etr, parts, line, stale, caseId }.
 */
export function watchGroups(board, opts) {
  const o = opts || {};
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const groups = new Map();
  for (const g of _offsiteGates(board)) {
    if (!watchMatches(g, o.sub, now, o.staleHours)) continue;
    const s = _sum(g) || {};
    const row = {
      unit: _str(g.unit), dealer: s.dealerName ? _dealerText(s) : '', component: _str(s.component), daysDown: _daysDown(s),
      etr: s.stage ? _etrText(s) : '', etrMissed: s.etrMissed === true, parts: _partsText(s), caseId: _str(g.caseId),
      stale: !!_sum(g) && s.stage !== 'ready' && _stale(s, now, o.staleHours),
      line: watchLine(g, s) || (WE_OWE.has(g.gate) ? '❗ ' + _cap(gateSentence(g.gate))
        : (!g.gate && ['stage', 'proposal', 'flag'].includes(g.decision) ? '📨 A follow-up is staged for approval.' : _cap(gateSentence(g.gate || 'NOTHING_DUE')))),
    };
    if (!matchesQuery([row.unit, s.dealerName, row.component].join(' '), o.q)) continue;
    const label = s.stageLabel && STAGE_ORDER.includes(s.stageLabel) ? s.stageLabel : STAGE_UNKNOWN;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  }
  const order = STAGE_ORDER.concat([STAGE_UNKNOWN]);
  return order.filter((l) => groups.has(l)).map((label) => ({
    label, rows: groups.get(label).sort((a, b) => (parseInt(b.daysDown, 10) || 0) - (parseInt(a.daysDown, 10) || 0) || a.unit.localeCompare(b.unit)),
  }));
}

const CLOSE_REASONS = Object.freeze({
  our_note: 'we posted it; seen in the thread', offsite_update: 'the dealer posted a newer update', pending_expiry: 'not approved in time',
  changed: 'the facts changed; a newer item replaces it', superseded_by_newer_question: 'the dealer asked a newer question',
  ai_skip: 'the AI review said skip', dm_failed: 'the DM could not be delivered', not_down: 'the unit is back in service',
  episode_changed: 'a new work request started', disabled: 'follow-ups were turned off', user: 'dismissed by you', justme: 'delivered to your Just Me DM',
});
const ACTIVITY_VERBS = Object.freeze({
  sent_seen: ['Sent', 'ok'], sent_dm: ['DM sent', 'ok'], dismissed: ['Dismissed', 'mute'], superseded: ['Superseded', 'mute'],
  expired: ['Expired', 'warn'], skipped: ['Skipped', 'mute'], closed: ['Closed', 'mute'],
});
function _closeWhy(r) {
  const cr = _str(r.close_reason);
  if (r.status === 'skipped' && r.judge_reason) return _cap('AI review: ' + _str(r.judge_reason));
  if (r.status === 'sent_dm') return _cap(CLOSE_REASONS.justme);
  if (r.status === 'dismissed' && cr && cr !== 'user') return _cap('Dismissed by you — note: ' + cr);
  if (GATE_SENTENCES[cr]) return _cap(GATE_SENTENCES[cr]);
  return _cap(CLOSE_REASONS[cr] || cr.replace(/_/g, ' '));
}

/**
 * activityRows(board, { sub, q, now }) -> [{ at, time, unit, verb, tone, what, why }] newest first: closed follow-up
 * rows (sent, DM sent, dismissed, superseded, expired, skipped, closed) and the units the last pass skipped.
 */
export function activityRows(board, opts) {
  const o = opts || {};
  if (!_boardOk(board)) return [];
  const out = [];
  for (const r of _arr(board.recent)) {
    if (!_obj(r)) continue;
    const v = ACTIVITY_VERBS[r.status] || [_cap(r.status).replace(/\.$/, ''), 'mute'];
    const f = _obj(r.facts) ? r.facts : {};
    out.push({ at: Number(r.closed_at) || 0, unit: _str(r.unit_id), verb: v[0], tone: v[1], what: FU_ACTION_LABELS[r.action] || _str(r.action),
      why: _closeWhy(r), search: [r.unit_id, f.dealerName, f.component].join(' '), sent: r.status === 'sent_seen' || r.status === 'sent_dm' });
  }
  if (o.sub !== 'sent') {
    for (const g of _offsiteGates(board)) {
      if (g.decision !== 'none' && g.decision !== 'watch') continue;
      if (WE_OWE.has(g.gate)) continue;
      const s = _sum(g) || {};
      out.push({ at: Number(g.at) || 0, unit: _str(g.unit), verb: g.decision === 'watch' ? 'Watching' : 'Skipped', tone: 'mute', what: 'Follow-up check',
        why: watchLine(g, s) || _cap(gateSentence(g.gate || 'NOTHING_DUE')), search: [g.unit, s.dealerName, s.component].join(' '), sent: false });
    }
  }
  return out.filter((x) => (o.sub === 'sent' ? x.sent : true) && matchesQuery(x.search, o.q))
    .sort((a, b) => b.at - a.at || a.unit.localeCompare(b.unit))
    .map((x) => Object.assign(x, { time: shortTime(x.at, o.now) }));
}

const RULE_WHY = Object.freeze({
  2: () => 'The dealer\'s promised update is overdue.',
  conflict: () => 'Sources disagree on the repair status, so the dealer is asked to confirm.',
  3: () => 'The ETR has passed.',
  4: () => 'The ETR is close; the dealer is asked to confirm it is still on track.',
  5: (c) => 'No dealer check-in for ' + (c.farEtrCheckInDays || 2) + ' business days while the ETR is still far off.',
  '5b': () => 'The repair looks at risk (parts, ETR slips or a stalled stage).',
  7: (c) => 'No dealer update in ' + (c.staleHours || 24) + ' h and no ETR on file.',
});
// src/autopilot/out-of-scope.js SIGNALS -> plain words.
const OOS_SIGNAL_TEXT = Object.freeze({
  vendor_out_of_scope: 'the vendor said it cannot finish the repair', afp_dealer_referral: 'AFP Dealer Referral executed',
  repair_complete_no: 'Repair Complete: No', reactivation_not_eligible: 'Reactivation Not Eligible',
  is_repair_complete_false: 'the work request closed with the repair not complete',
});
/** whySentence(why, cfg) -> one plain "Why this" sentence for a stored why_json entry. */
export function whySentence(w, cfg) {
  const s = _str(w).trim();
  const c = cfg || {};
  let m;
  if ((m = /^template rule (\S+)$/.exec(s))) return RULE_WHY[m[1]] ? RULE_WHY[m[1]](c) : 'Follow-up rule ' + m[1] + '.';
  if ((m = /^ETR (\d{4}-\d{2}-\d{2}) passed$/.exec(s))) return 'The ETR ' + _md(m[1]) + ' passed.';
  if ((m = /^last dealer update (.+)$/.exec(s))) return 'Last dealer update ' + m[1] + '.';
  if ((m = /^commitment due (.+)$/.exec(s))) return 'The dealer said they would update by ' + m[1] + '.';
  if (s === 'canonical reply_to_vendor') return 'The dealer is waiting on a reply from us.';
  if (s === 'canonical decision_required') return 'The dealer needs a decision from us.';
  if (s === 'canonical awaiting_reply') return 'A reply from us is still pending.';
  if (s === 'dealer note asks us') return 'The dealer\'s latest note asks us a question.';
  if (s === 'vendor comment asks us') return 'The vendor\'s latest Relay comment asks us a question.';
  if ((m = /^canonical (decision_required|reply_to_vendor|awaiting_reply) \(no vendor message\)$/.exec(s))) {
    return 'The case summary flags ' + ({ decision_required: 'a decision', reply_to_vendor: 'a reply', awaiting_reply: 'a pending reply' })[m[1]]
      + ' for us, but no vendor-visible message asks for it.';
  }
  if (s === 'repair complete') return 'The dealer or AAP reports the repair complete, but AAP still shows the unit Unavailable.';
  if ((m = /^1P out of scope: (.+)$/.exec(s))) {
    const said = m[1].split(/,\s*/).map((k) => OOS_SIGNAL_TEXT[k] || k.replace(/_/g, ' '));
    return 'The 1P vendor\'s work request shows it is out of scope (' + said.join('; ') + ').';
  }
  if (s === '1P WR closed; no dealer work request in the journey yet') return 'The 1P work request is closed and no dealer work request exists yet.';
  if ((m = /^new off-site (.+)$/.exec(s))) return 'New off-site ' + m[1].replace(/\betr\b/gi, 'ETR') + ' to record in Relay.';
  return _cap(s);
}

/** recipientLabel(action, row, cfg) -> the suggested recipient (a channel / tier label; rows carry no named contact). */
export function recipientLabel(action, r, cfg) {
  const c = cfg || {};
  if (action === 'updateRequest') {
    if (!(r && r.escalate === true)) return 'Dealer (Decisiv thread)';
    const why = r.escalate_reason === 'call_attempts' ? 'calls went unanswered'
      : (r.escalate_reason === 'no_update_3d' ? 'no update in ' + (c.escalateNoUpdateDays || 3) + ' days' : _str(r.escalate_reason).replace(/_/g, ' '));
    return 'Dealer (Decisiv thread) + escalation: ' + why;
  }
  const arr = _arrMode(r);
  if (arr === 'dealer') return 'Dealer (Decisiv thread)';
  if (arr === 'dtna') return 'Dealer (DTNA case)';
  if (arr === 'proposal') return 'Dealer portal or phone (no Relay Garage work order)';
  if (action === 'updateRequestRelay' || _towBreach(r) || arr === 'relay') {
    const ref = r && _obj(r.ref) ? r.ref : {};
    const vendor = _str(ref.vendor).trim();
    return (vendor ? vendor + ' · ' : '') + 'Relay Garage comment' + (action === 'towCheck' ? ' on the tow WR' : '') + ' (vendor-visible) · '
      + (ref.vendorSync === 'vendor_system' ? 'also synced to vendor system' : 'Relay Garage only');
  }
  if (action === 'towCheck') return 'You (internal tow check, nothing is sent)';
  if (action === 'mcsBuddyEscalation') return 'MCS Buddy (Slack DM to the one MCS contact in Contact Book)';
  if (action === 'mcsHveEscalation') return 'MCS High Value Estimate (AAP escalation, internal only) + Slack DM to the MCS Buddy';
  return ({
    dtnaUpdateRequest: 'Dealer (DTNA case)', offsiteUpdate: 'Relay WR comment',
    arrivalOffsiteUpdate: 'Relay WR comment', arrivalDealerNote: 'Dealer (Decisiv thread)',
    dealerQuestion: 'You (Just Me DM)', decisionNeeded: 'You (internal, not sent or DM\'d)', completeFlag: 'You (flip the unit to Active in AAP)', proposalText: 'Dealer portal or phone (no Relay Garage work order)',
  })[action] || '';
}

/** sourceLinks(facts, ref, fleetRow) -> [{ label, url }]; url is '' for a text-only reference, else an https link. */
export function sourceLinks(f, ref, fleetRow) {
  const facts = _obj(f) ? f : {};
  const rf = _obj(ref) ? ref : {};
  const fr = _obj(fleetRow) ? fleetRow : {};
  const out = [];
  const du = _https(facts.refUrl) || _https(rf.refUrl);
  if (du) out.push({ label: 'Decisiv case ↗', url: du });
  const su = _https(fr.serviceUrl);
  if (su) out.push({ label: 'AAP WR ↗', url: su });
  else if (_str(fr.workRequestId)) out.push({ label: 'Relay WR ' + _str(fr.workRequestId), url: '' });
  const dn = _str(facts.dtnaCaseNo || rf.dtnaCaseNo);
  if (/^\d{1,12}$/.test(dn)) out.push({ label: 'DTNA case ' + dn, url: '' });
  return out;
}

/**
 * dmPreviewText(row) -> the Just Me DM a dealerQuestion row becomes (twin of followup_assist _dmText without the
 * self-mention; the question itself is read from the dealer thread when the DM is sent, so a placeholder stands in).
 * A decisionNeeded row (never DM'd) renders the same lines with "Decision needed (internal)".
 */
export function dmPreviewText(row) {
  const r = _obj(row) ? row : {};
  const f = _obj(r.facts) ? r.facts : {};
  const at = Number(r.note_at);
  const asked = Number.isFinite(at) && at > 0 ? ' (' + _md(at) + ' ' + _pad2(new Date(at).getHours()) + ':' + _pad2(new Date(at).getMinutes()) + ')' : '';
  // Rows without askedSide (staged before it existed, or gate-only cards) keep the dealerQuestion wording.
  const side = _str(f.askedSide || r.side);
  const asker = side ? DM_ASKED_SIDES.has(side) : r.action !== 'decisionNeeded';
  // A vendor question is named after the vendor (askedBy), never the dealer.
  const name = side === 'vendor' ? (_str(f.askedBy) || 'Vendor') : (_str(f.dealerName) || 'Dealer');
  const who = asker ? name + ' asked' : 'Decision needed (internal)';
  const lines = [
    '❓ *' + (_str(f.unit) || _str(r.unit_id)) + '* · ' + who + asked + ': "' + (asker ? '‹question from the dealer thread›' : '‹question from the case summary›') + '"',
    'CONTEXT: ' + (_str(f.stageLabel) || 'STAGE UNKNOWN') + ' · ETR ' + (_md(f.etr) || 'NONE') + ' · PARTS ' + (_str(f.partsStatus) || '—')
      + (Number.isFinite(f.downtimeDays) ? ' · DOWN ' + f.downtimeDays + ' DAYS' : ''),
  ];
  if (_https(f.refUrl)) lines.push('Decisiv ↗');
  lines.push('_Nothing was sent to the dealer._');
  return lines.join('\n');
}

/** offsiteSummaryText(facts) -> the off-site facts an Offsite Update records (the comment itself is drafted when opened). */
export function offsiteSummaryText(f) {
  const x = _obj(f) ? f : {};
  const asOf = _md(x.stageAsOf);
  const lines = ['STAGE: ' + (_str(x.stageLabel) || 'UNKNOWN') + (asOf ? ' AS OF ' + asOf : ''), 'ETR: ' + (_md(x.etr) ? _md(x.etr) + (x.etrMissed ? ' (MISSED)' : '') : 'NONE')];
  const p = _partsText(x);
  if (p) lines.push('PARTS: ' + p.toUpperCase());
  if (_str(x.dealerName)) lines.push('DEALER: ' + _dealerText(x).toUpperCase());
  return lines.join('\n');
}

/** towCheckText(facts) -> '🚚 TOW <unit> <from> → <to> (<direction>): WR created <m/d h:mm AM>, <n> h ago, no pickup/completion seen'. */
export function towCheckText(f) {
  const x = _obj(f) ? f : {};
  const created = Number.isFinite(x.towCreatedAt) ? x.towCreatedAt : null;
  let when = '';
  if (created != null) {
    const d = new Date(created);
    const h = d.getHours();
    when = 'WR created ' + _md(created) + ' ' + (h % 12 || 12) + ':' + _pad2(d.getMinutes()) + (h < 12 ? ' AM' : ' PM');
  }
  const head = '🚚 TOW ' + [_str(x.unit), (_str(x.towFrom) || '?') + ' → ' + (_str(x.towTo) || '?')].filter(Boolean).join(' ')
    + (_str(x.towDirection) ? ' (' + _str(x.towDirection) + ')' : '');
  const tail = [when, Number.isFinite(x.towHours) ? x.towHours + ' h ago' : '', 'no pickup/completion seen'].filter(Boolean);
  return head + ': ' + tail.join(', ');
}

// Slack mrkdwn escaping and the https rule of followup_assist (_esc, _https), for the MCS twin.
const _slackEsc = (s) => _str(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const _slackHttps = (u) => { const s = _str(u).trim(); return /^https:\/\/[^\s"'<>|]+$/i.test(s) ? s : ''; };
/**
 * mcsPreviewText(facts) -> the MCS_OUT_OF_SCOPE Slack DM an mcsBuddyEscalation row becomes. Twin of followup_assist
 * _mcsText (pinned by tests/followup-mcs-template.test.js); the sender also runs the vendor quote through the
 * sharing redaction before it builds the text.
 */
export function mcsPreviewText(f) {
  const s = _obj(f) ? f : {};
  const sig = _arr(s.signals);
  const lines = ['🔧 *' + _slackEsc(s.unit) + '* · ' + _slackEsc(s.vendor || '1P vendor') + (_str(s.ro).trim() ? ' RO ' + _slackEsc(_str(s.ro).trim()) : '')
    + ': out of scope for 1P vendor.' + (_str(s.quote).trim() ? ' "' + _slackEsc(_str(s.quote).trim()) + '"' : '')];
  const internal = [];
  if (sig.includes('afp_dealer_referral')) internal.push('AFP Dealer Referral executed');
  const rc = sig.includes('repair_complete_no') || sig.includes('is_repair_complete_false');
  const ne = sig.includes('reactivation_not_eligible');
  if (rc || ne) internal.push([rc ? 'Repair Complete: No' : '', ne ? 'Reactivation Not Eligible' : ''].filter(Boolean).join(', '));
  if (internal.length) lines.push('Internal: ' + internal.join(' / ') + '.');
  lines.push('Needs dealer referral + tow.');
  const links = [];
  const su = _slackHttps(s.serviceUrl);
  const du = _slackHttps(s.refUrl);
  if (su) links.push('<' + su + '|AAP WR ↗>');
  if (du) links.push('<' + du + '|Decisiv ↗>');
  if (/^\d{1,12}$/.test(_str(s.dtnaCaseNo))) links.push('DTNA case ' + _str(s.dtnaCaseNo));
  if (links.length) lines.push('Links: ' + links.join(' · '));
  const tail = [Number.isFinite(s.downtimeDays) ? 'Down ' + s.downtimeDays + ' d' : '', _str(s.domicile).trim() ? 'domicile ' + _slackEsc(_str(s.domicile).trim()) : ''].filter(Boolean).join(', ');
  if (tail) lines.push(tail.charAt(0).toUpperCase() + tail.slice(1) + '.');
  const body = lines.join('\n');
  return body.length > 1800 ? body.slice(0, 1799) + '…' : body;
}

function _hveMoney(n) {
  const v = Math.round(n * 100) / 100;
  const fixed = Number.isInteger(v) ? String(v) : v.toFixed(2);
  const parts = fixed.split('.');
  return '$' + parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (parts[1] ? '.' + parts[1] : '');
}
/**
 * hvePreviewText(facts) -> the Slack DM an mcsHveEscalation row becomes once the escalation is approved. Twin of
 * followup_assist _hveText (pinned by tests/followup-mcs-hve-template.test.js).
 */
export function hvePreviewText(f) {
  const s = _obj(f) ? f : {};
  const amt = typeof s.amount === 'number' && Number.isFinite(s.amount) && s.amount > 0 ? s.amount : null;
  const vendor = _str(s.vendor).trim();
  const clip80 = vendor.length > 80 ? vendor.slice(0, 79) + '…' : vendor;
  const lines = ['⚠️ *' + _slackEsc(s.unit) + '*' + (vendor ? ' · ' + _slackEsc(clip80) : '') + ': estimate waiting for approval · '
    + (amt != null ? 'EST ' + _hveMoney(amt) : 'amount unknown')];
  if (s.source === 'offsite') lines.push('Off-site estimate, escalated on detection.');
  else {
    const since = Number.isFinite(s.anchorAt) ? ' (since ' + _md(s.anchorAt) + ' ' + _pad2(new Date(s.anchorAt).getHours()) + ':' + _pad2(new Date(s.anchorAt).getMinutes()) + ')' : '';
    lines.push('Internal AAP estimate not approved for 4 h' + since + '.');
  }
  lines.push('Escalating to MCS High Value Estimate.');
  const links = [];
  const su = _slackHttps(s.serviceUrl);
  const du = _slackHttps(s.refUrl);
  if (su) links.push('<' + su + '|AAP WR ↗>');
  if (du) links.push('<' + du + '|Decisiv ↗>');
  if (links.length) lines.push('Links: ' + links.join(' · '));
  if (Number.isFinite(s.downtimeDays)) lines.push('Down ' + s.downtimeDays + ' d.');
  const body = lines.join('\n');
  return body.length > 1800 ? body.slice(0, 1799) + '…' : body;
}

/** arrivalFactLine(ms) -> 'UNIT ARRIVED 11/29 2:10 PM PER GPS' or '' (same text as relay-actions.js arrivalLine). */
export function arrivalFactLine(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const h = d.getHours();
  return 'UNIT ARRIVED ' + _md(ms) + ' ' + (h % 12 || 12) + ':' + _pad2(d.getMinutes()) + (h < 12 ? ' AM' : ' PM') + ' PER GPS';
}

function _detailRows(r, g) {
  const rows = [];
  const v = (x) => (x == null || x === '' ? '—' : (typeof x === 'object' ? JSON.stringify(x) : String(x)));
  if (r) {
    rows.push(['Status', v(r.status)], ['Action', v(r.action)], ['Template', v(r.template)], ['Gate', v(r.gate)], ['Follow-up id', v(r.followup_id)],
      ['Fingerprint', v(r.fingerprint)], ['Staged', formatTime(r.staged_at)], ['Updated', formatTime(r.updated_at)],
      ['Asks', _arr(r.asks).map((a) => (_obj(a) ? _str(a.key) : _str(a))).join(', ') || '—'],
      ['Confirm asks', _arr(r.confirmAsks).map((a) => (_obj(a) ? _str(a.text) : _str(a))).join(' | ') || '—'],
      ['Commitment', v(r.commitment)], ['Case', v(r.case_id)]);
  }
  if (g) rows.push(['Last check', formatTime(g.at)], ['Decision (last check)', v(g.decision)], ['Gate (last check)', v(g.gate)], ['Gate detail', v(g.gateDetail)]);
  const f = r && _obj(r.facts) ? r.facts : (_sum(g) || {});
  for (const k of Object.keys(f)) rows.push(['facts.' + k, v(f[k])]);
  return rows;
}

/**
 * cardModel(row, gate, { cfg, fleetRow, now }) -> the card view model (Part C). row may be null (a gate-only
 * "dealer asked us" card built from the last pass summary). preview: the refMode the view renders the template text
 * with (same sendOpts as the modal); text: the ready text for the other kinds.
 */
export function cardModel(row, gate, opts) {
  const o = opts || {};
  const cfg = o.cfg || {};
  const r = _obj(row) ? row : null;
  const g = _obj(gate) ? gate : null;
  const m = r ? followUpItems([r])[0] : null;
  // A gate-only card is a dealer question unless the pass said no dealer message backs the gate.
  const action = r ? _str(r.action) : (g && g.gateDetail === 'decision_needed' ? 'decisionNeeded' : 'dealerQuestion');
  const f = r && _obj(r.facts) ? r.facts : (_sum(g) || {});
  const unit = _str((r && r.unit_id) || (g && g.unit) || f.unit);
  const status = r ? _str(r.status) : 'open';
  const shadow = status === 'shadow';
  const tags = [];
  if (action === 'dtnaUpdateRequest') tags.push({ label: 'DTNA POST', tone: 'info' });
  const n = r && Number.isInteger(r.repeat_n) ? r.repeat_n : 0;
  if (n >= 2) tags.push({ label: n === 2 ? '2ND REQUEST' : (n === 3 ? '3RD REQUEST' : '4TH+ REQUEST'), tone: 'warn' });
  if (action === 'completeFlag') tags.push({ label: '⚠ STILL UNAVAILABLE IN AAP', tone: 'bad' });
  if (r && r.escalate === true) tags.push({ label: 'ESCALATION', tone: 'bad' });
  if (action === 'mcsHveEscalation') tags.push({ label: f.source === 'offsite' ? 'OFFSITE · IMMEDIATE' : 'INTERNAL · 4H', tone: 'warn' });
  if (f.etrMissed === true && action !== 'completeFlag') tags.push({ label: 'ETR MISSED', tone: 'warn' });
  if (r && action === 'dealerQuestion' && status === 'sent_dm') tags.push({ label: 'DM SENT', tone: 'mute' });
  if (shadow) tags.push({ label: 'SHADOW', tone: 'mute' });

  let text = '';
  let textLabel = 'Message, as it will be posted';
  const preview = m ? m.preview : null;
  if (action === 'proposalText' || _arrMode(r) === 'proposal') textLabel = 'Proposal text (copy it into the portal or a call)';
  else if (action === 'completeFlag') { text = completeFlagText(r); textLabel = 'Flag'; }
  else if (action === 'dealerQuestion') { text = dmPreviewText(r || { unit_id: unit, facts: f }); textLabel = 'Just Me DM preview (the question is read from the dealer thread when the DM is sent)'; }
  else if (action === 'decisionNeeded') { text = dmPreviewText(r || { unit_id: unit, facts: f, action }); textLabel = 'Internal decision (nothing is sent and no DM goes out)'; }
  else if (action === 'towCheck' && !_towBreach(r)) { text = towCheckText(f); textLabel = 'Internal tow check (nothing is sent and no DM goes out)'; }
  else if (action === 'mcsHveEscalation') { text = hvePreviewText(f); textLabel = 'Slack DM to the MCS Buddy, sent after you approve the escalation · facts the AAP escalation is drafted from'; }
  else if (action === 'mcsBuddyEscalation') { text = mcsPreviewText(f); textLabel = 'Slack DM to the MCS Buddy, sent only when you click Send to MCS Buddy'; }
  else if (action === 'offsiteUpdate' || action === 'arrivalOffsiteUpdate') {
    const arrived = action === 'arrivalOffsiteUpdate' ? arrivalFactLine(f.arrivedAt) : '';
    text = offsiteSummaryText(f) + (arrived ? '\n' + arrived : '');
    textLabel = 'Drafted when you open the Relay comment · facts it records';
  }

  const why = [];
  const add = (s) => { if (s && !why.includes(s)) why.push(s); };
  const rawWhy = r ? _arr(r.why).map(_str) : [];
  // "ETR <date> passed" already says what rule 3 says.
  const etrPassed = rawWhy.some((w) => /^ETR \d{4}-\d{2}-\d{2} passed$/.test(w));
  for (const w of rawWhy) if (!(etrPassed && w === 'template rule 3')) add(whySentence(w, cfg));
  if (n >= 2) add('Asked ' + n + ' times; last asked ' + (_md(r.last_asked_at) || 'earlier') + '.');
  if (r && r.judge_decision) add('AI review: ' + _str(r.judge_decision) + (r.judge_reason ? ' — ' + _str(r.judge_reason) : '') + '.');
  // The WE_OWE sentences say "the dealer is waiting"; a decisionNeeded card has no dealer message behind it.
  if (g && WE_OWE.has(g.gate) && action !== 'decisionNeeded') add(_cap(gateSentence(g.gate)));
  if (!why.length) add(_cap(gateSentence((g && g.gate) || 'NOTHING_DUE')));

  const ref = r && _obj(r.ref) ? r.ref : {};
  const sum = _sum(g) || {};
  const buttons = m ? Object.assign({}, m.buttons) : { decisiv: false, dtna: false, relay: false, dismiss: false, mcs: false, escalate: false };
  const caseId = _str((r && r.case_id) || (g && g.caseId));
  buttons.answer = QUESTION_ACTIONS.has(action);
  buttons.openCase = !!caseId;
  return {
    id: m ? m.id : 'gate:' + unit, unit, action, kind: CARD_KINDS[action] || { key: 'update', tag: _str(action) }, tags, status, shadow,
    dealer: _dealerText(f), component: _str(f.component), daysDown: _daysDown(f), recipient: recipientLabel(action, r, cfg),
    staged: r && Number.isFinite(r.staged_at) ? 'staged ' + shortTime(r.staged_at, o.now) : '',
    preview, template: m ? m.template : '', text, textLabel, why, sources: sourceLinks(f, ref, o.fleetRow), buttons, caseId,
    refMode: _str(ref.refMode || sum.refMode), dtnaCaseId: _str(ref.dtnaCaseId || sum.dtnaCaseId),
    label: m ? m.label : '', item: m, search: [unit, f.dealerName, f.component].join(' '),
    details: () => _detailRows(r, g),
  };
}

// ⚙ drawer: [key, label, unit, help]. intervalMin writes intervalMs (minutes × 60000).
export const SETTINGS_RULES = Object.freeze([
  ['intervalMin', 'Run every', 'min', 'How often Autopilot checks the fleet.'],
  ['staleHours', 'Stale after', 'hours', 'No dealer update for this long counts as stale.'],
  ['escalateNoUpdateDays', 'Escalate after', 'days', 'With no update for this long, the escalation contacts are added.'],
  ['ourAskCooldownHours', 'Cooldown between asks', 'hours', 'Minimum time between two of our requests to the same dealer.'],
  ['maxAsks', 'Max asks per message', 'asks', 'How many NEED lines one message can carry.'],
  ['farEtrCheckInDays', 'Far-ETR check-in', 'business days', 'Check in this often while the ETR is still far off.'],
  ['commitmentGraceHours', 'Commitment grace', 'hours', 'Extra time after the dealer\'s promised update before we follow up.'],
]);
export const MODE_SEGMENTS = Object.freeze([['off', 'Off'], ['shadow', 'Shadow'], ['approval', 'Approve'], ['auto', 'Auto']]);
export const WEEKDAYS = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

/** settingsRange(key, followUpMeta) -> { min, max } from main's ranges, or null. */
export function settingsRange(key, meta) {
  const m = _obj(meta) ? meta : {};
  if (key === 'intervalMin') {
    const r = _obj(m.intervalMs) ? m.intervalMs : null;
    return r ? { min: Math.max(1, Math.ceil(r.min / 60000)), max: Math.floor(r.max / 60000) } : null;
  }
  const r = _obj(m.ranges) && _obj(m.ranges[key]) ? m.ranges[key] : null;
  return r ? { min: r.min, max: r.max } : null;
}

/** settingsValue(key, status) -> the stored value shown in the field. */
export function settingsValue(key, status) {
  const c = status && _obj(status.config) ? status.config : {};
  if (key === 'intervalMin') return Number.isFinite(c.intervalMs) ? Math.round(c.intervalMs / 60000) : null;
  const fu = _fuCfg(status);
  return Number.isFinite(fu[key]) ? fu[key] : null;
}

/** settingsPatch(key, raw, followUpMeta) -> { ok:true, patch } | { ok:false, error }: whole numbers in main's range only. */
export function settingsPatch(key, raw, meta) {
  const r = settingsRange(key, meta);
  if (!r) return { ok: false, error: 'This setting is not available.' };
  const s = _str(raw).trim();
  const err = { ok: false, error: 'Enter a whole number from ' + r.min + ' to ' + r.max + '.' };
  if (!/^\d+$/.test(s)) return err;
  const n = parseInt(s, 10);
  if (n < r.min || n > r.max) return err;
  return { ok: true, patch: key === 'intervalMin' ? { intervalMs: n * 60000 } : { followUp: { [key]: n } } };
}

/** businessHoursPatch(current, change) -> { ok:true, patch } with the full businessHours object | { ok:false, error }. */
export function businessHoursPatch(cur, change) {
  const b = Object.assign({ enabled: false, start: 7, end: 18, days: [1, 2, 3, 4, 5] }, _obj(cur) ? cur : {}, _obj(change) ? change : {});
  const start = Number(b.start);
  const end = Number(b.end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 23 || !(start < end)) return { ok: false, error: 'Start must be before end (hours 0–23).' };
  const days = [...new Set(_arr(b.days).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((x, y) => x - y);
  if (!days.length) return { ok: false, error: 'Pick at least one day.' };
  return { ok: true, patch: { followUp: { businessHours: { enabled: b.enabled === true, start, end, days } } } };
}

/** actionModeRows(status) -> [{ action, label, mode, segments:[{ mode, label, locked, title }] }] (lock list from main). */
export function actionModeRows(status) {
  const s = status || {};
  const meta = _obj(s.followUpMeta) ? s.followUpMeta : {};
  const fu = _fuCfg(s);
  const acts = _obj(fu.actions) ? fu.actions : {};
  const list = _arr(meta.actions).length ? _arr(meta.actions) : Object.keys(acts);
  const locked = new Set(_arr(meta.autoLocked));
  return list.map((a) => ({
    action: _str(a), label: FU_ACTION_LABELS[a] || _str(a), mode: _obj(acts[a]) ? _str(acts[a].mode) : '',
    segments: MODE_SEGMENTS.map(([mode, label]) => {
      const lk = mode === 'auto' && locked.has(a);
      return { mode, label: lk ? label + ' 🔒' : label, locked: lk, title: lk ? AUTO_LOCKED_TITLE : '' };
    }),
  }));
}

/** saveErrorText(result) -> the inline message for a failed set-config (a locked Auto -> 'Auto-send not enabled yet'). */
export function saveErrorText(res) {
  const r = res || {};
  if (r.code === 'LOCKED_V2' && /\.mode$/.test(_str(r.field))) return AUTO_LOCKED_TITLE;
  return codeMessage(r.code) + (r.field ? ' (' + _str(r.field) + ')' : '');
}

/** justMeText(status) -> the read-only Just Me DM channel line. */
export function justMeText(status) {
  const ch = status && _obj(status.followUp) && _obj(status.followUp.justMeChannel) ? status.followUp.justMeChannel : null;
  if (!ch || (!ch.name && !ch.id)) return 'Not detected yet';
  return (ch.name ? '#' + _str(ch.name) : '') + (ch.id ? (ch.name ? ' · ' : '') + _str(ch.id) : '') + (Number.isFinite(ch.at) ? ' · seen ' + formatTime(ch.at) : '');
}
