// tests/autopilot-view-logic.test.js — fleet-autopilot §B12.2 renderer: pure helpers in
// views/autopilot-logic.js (reason sentences, state badges, evidence row model, supervisor banner
// incl. R13, live-reads text, unitsNotInFleet R14, re-check label) and the view in a fake DOM
// (no jsdom in the repo): an <img onerror=…> evidence value is set as textContent (AC-20).
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createExtDom, createBus, ExtElement } from './fixtures/zoom/fake-dom-ext.js';

// bridge.js reads window.app.platform at import time (toolbar.js imports bridge.js).
if (typeof globalThis.window === 'undefined') globalThis.window = { app: { platform: 'win32' } };
ExtElement.prototype.replaceChildren = function replaceChildren() { this.children = []; };

const L = await import('../renderer/src/js/views/autopilot-logic.js');
const view = await import('../renderer/src/js/views/autopilot.js');
const apiMod = await import('../renderer/src/js/views/autopilot-api.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const XSS = '<img src=x onerror="alert(1)">';
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function walk(n, out = []) {
  for (const c of (n && n.children) || []) { out.push(c); walk(c, out); }
  return out;
}

describe('autopilot-logic helpers', () => {
  it('reason sentences cover every detection reason code; unknown codes stay readable', () => {
    for (const code of ['OOS', 'DWELL_EXCEEDED', 'LONG_DWELL_LISTED', 'ETA_OVERDUE_VERIFIED', 'ETA_PAST_UNVERIFIED', 'ETA_NOT_PROVIDED',
      'UPDATE_STALE', 'ANNOTATION_STALE', 'WAITING_PARTS', 'WAITING_ESTIMATE_APPROVAL', 'AWAITING_SCHEDULING', 'STATUS_CONFLICT',
      'REPAIRED_UNVERIFIED', 'RECURRING_DEFECT', 'DOWN_SINCE_UNKNOWN']) {
      expect(L.reasonSentence(code)).not.toMatch(/^Reason code/);
    }
    expect(L.reasonSentence('X_NEW')).toBe('Reason code: X_NEW');
  });

  it('state badges for all twelve states', () => {
    expect(Object.keys(L.STATE_BADGES).length).toBe(12);
    expect(L.stateBadge('NEEDS_REVIEW')).toEqual({ label: 'Needs review', tone: 'action', className: 'ap-badge ap-badge--action' });
    expect(L.stateBadge('???').tone).toBe('mute');
  });

  it('event sentences: transitions, eta_due, aborts and unknown codes', () => {
    expect(L.eventSentence({ kind: 'transition', to_state: 'RESOLVED', reason_code: 'resolved' })).toBe('Moved to Resolved. AAP shows the unit Active on a newer API build.');
    expect(L.eventSentence({ kind: 'transition', to_state: 'QUEUED', reason_code: 'eta_due:2026-11-20' })).toBe('The ETC date 2026-11-20 arrived.');
    expect(L.eventSentence({ kind: 'control', reason_code: 'aborted:master_pause' })).toMatch(/Paused by the Pause control/);
    expect(L.eventSentence({ kind: 'unchanged', reason_code: 'evidence_unchanged' })).toMatch(/conclusion was kept/);
    expect(L.eventSentence({ kind: 'x', reason_code: 'zzz' })).toBe('Reason code: zzz');
  });

  it('evidence row model keeps an XSS value as a plain string and flags conflicts', () => {
    const rows = L.evidenceRows([
      { evidence_id: 'ev_a', source: 'email', field: 'note', value_text: XSS, observed_at: null, retrieved_at: Date.UTC(2026, 10, 20, 12), freshness: 'UNKNOWN', confidence: 0.5, trust: 'untrusted_text', authority_tag: 'notes/email', conflict_group: null },
      { evidence_id: 'ev_b', source: 'decisiv', field: 'stage', value_text: 'ready', observed_at: 1, retrieved_at: 2, freshness: 'RECENT', confidence: 0.9, trust: 'structured', authority_tag: 'decisiv', conflict_group: 'cf_status' },
      { evidence_id: 'ev_c', source: 'aap_cache', field: 'lifecycleState', value_text: 'Unavailable', retrieved_at: 2, freshness: 'RECENT', confidence: 0.9, trust: 'structured' },
    ], { cf_status: ['ev_b', 'ev_c'] });
    expect(rows[0].value).toBe(XSS);
    expect(typeof rows[0].value).toBe('string');
    expect(rows[0]).toMatchObject({ trust: 'untrusted text', observed: '—', conflict: false, confidence: '0.50' });
    expect(rows[1].conflict).toBe(true);
    expect(rows[2].conflict).toBe(true);
  });

  it('acceptance F1: a cited earlier-run row keeps source and trust, is marked earlierRun with its run id, and is not a conflict of this run', () => {
    const rows = L.evidenceRows([
      { evidence_id: 'ev_old', run_id: 'run_1', cited_from_run: true, source: 'email', field: 'note', value_text: 'x', retrieved_at: 2, freshness: 'STALE', confidence: 0.5, trust: 'untrusted_text', conflict_group: 'cf_old' },
    ], { cf_old: ['ev_old'] });
    expect(rows[0]).toMatchObject({ source: 'email', trust: 'untrusted text', earlierRun: true, runId: 'run_1', conflict: false, conflictGroup: '' });
  });

  it('supervisor banner: shown only when master ON and the supervisor is off; R13 env override disables the button', () => {
    expect(L.supervisorBanner({ enabled: false, supervisorEnabled: false })).toBe(null);
    expect(L.supervisorBanner({ enabled: true, supervisorEnabled: true })).toBe(null);
    expect(L.supervisorBanner({ enabled: true, supervisorEnabled: false, supervisorEnvOverride: null })).toEqual({
      text: 'Autopilot runs under the worker supervisor, which is off. Enable it and restart the app to start Autopilot.',
      buttonLabel: 'Enable supervisor (restart required)', buttonDisabled: false,
    });
    expect(L.supervisorBanner({ enabled: true, supervisorEnabled: false, supervisorEnvOverride: '0' })).toMatchObject({
      text: 'Supervisor disabled by the FLEET_WORKERS environment variable', buttonDisabled: true,
    });
    expect(L.supervisorBanner({ enabled: true, supervisorEnabled: false }, { restartPending: true }).text).toBe('Restart the app to start Autopilot');
  });

  it('run buttons: Run now and Run harness are disabled with the supervisor off; harness disabled after it ran today', () => {
    expect(L.runButtons({ enabled: true, supervisorEnabled: false, runState: 'running' })).toMatchObject({ runNowDisabled: true, harnessDisabled: true });
    expect(L.runButtons({ enabled: true, supervisorEnabled: true, runState: 'running' })).toMatchObject({ runNowDisabled: false, harnessDisabled: false });
    expect(L.runButtons({ enabled: true, supervisorEnabled: true, runState: 'running', harnessRanToday: true })).toMatchObject({ runNowDisabled: false, harnessDisabled: true, harnessHint: 'The harness already ran today.' });
    expect(L.runButtons({ enabled: true, supervisorEnabled: true, runState: 'paused' }).runNowDisabled).toBe(true);
  });

  it('live-reads text cites approval item 5 with the D-1 scope and the V2 warm-only tool reads', () => {
    expect(L.LIVE_READS_TEXT).toMatch(/approval item 5/);
    expect(L.LIVE_READS_TEXT).toMatch(/AAP getService and Decisiv case status\/activity, only on an already-open session \(warm-only\)/);
    expect(L.LIVE_READS_TEXT).toMatch(/tools read the cache first and make at most one warm-only live read per source per run/);
    expect(L.LIVE_READS_TEXT).toMatch(/DTNA and Aperia use cached data/);
    expect(L.LOCKED_WRITE_TEXT).toBe('Not available in V2 (shadow mode)');
  });

  it('unitsNotInFleet list and text (R14)', () => {
    expect(L.unitsNotInFleet({ scope: { unitsNotInFleet: ['IND260261', '9010424'] } })).toEqual(['IND260261', '9010424']);
    expect(L.unitsNotInFleetText({ scope: { unitsNotInFleet: ['IND260261'] } })).toBe('Listed units with no AAP fleet row: IND260261');
    expect(L.unitsNotInFleetText({})).toBe('');
  });

  it('re-check label is a schedule hint, never a deadline; empty for RESOLVED / PAUSED', () => {
    const t = new Date(2026, 10, 20, 9, 5).getTime();
    expect(L.recheckLabel({ state: 'MONITORING', next_review_at: t, next_attempt_at: null })).toBe('Autopilot will re-check by 2026-11-20 09:05');
    expect(L.recheckLabel({ state: 'WAITING_FOR_DATA', next_review_at: t + 1e7, next_attempt_at: t })).toBe('Autopilot will re-check by 2026-11-20 09:05');
    expect(L.recheckLabel({ state: 'RESOLVED', next_review_at: t })).toBe('');
    expect(L.recheckLabel({ state: 'PAUSED', next_review_at: t })).toBe('');
    expect(L.recheckLabel({ state: 'QUEUED' })).toBe('');
  });

  it('findings sections, review buttons, all-units confirm, unit parsing', () => {
    const s = L.findingsSections({ confirmedFacts: [{ statement: XSS }], actionsRequiringApproval: [{ action: 'Ask vendor', rationale: 'r', owner: 'fleet' }] });
    expect(s.map((x) => x.title)).toEqual(['Confirmed facts', 'Evidence-based inferences', 'Missing information', 'Recommended actions', 'Actions requiring approval']);
    expect(s[0].items).toEqual([XSS]);
    expect(s[4]).toMatchObject({ items: ['Ask vendor — r (owner: fleet)'], badge: 'Requires approval — not executed in V1' });
    expect(L.reviewButtons('RECOMMENDATION_READY')).toEqual({ acknowledge: true, accept: false, rerun: true });
    expect(L.reviewButtons('NEEDS_REVIEW')).toEqual({ acknowledge: false, accept: true, rerun: true });
    expect(L.reviewButtons('INVESTIGATING').rerun).toBe(false);
    expect(L.allUnitsConfirmText(33)).toMatch(/33 units in scope/);
    expect(L.parseUnits(' b13014, 322283\n322283 ;x1')).toEqual(['B13014', '322283', 'X1']);
  });

  it('the logic module touches no DOM, window or IPC', () => {
    const src = fs.readFileSync(path.join(ROOT, 'renderer', 'src', 'js', 'views', 'autopilot-logic.js'), 'utf8');
    expect(src).not.toMatch(/\b(document|window|ipcRenderer|innerHTML)\b/);
    expect(src).not.toMatch(/^import /m);
  });
});

describe('V2 logic (§10.3, AC-27, AC-28, AC-37)', () => {
  const PASS = {
    fleet_rows: 25, duplicate_rows: 2, invalid_rows: 3, eligible: 9, excluded_trailer: 4, excluded_hostler: 4, excluded_unsupported: 1,
    type_unknown: 1, type_conflict: 1, down_eligible: 6, case_open: 5, below_threshold: 1, out_of_filter: 0, feature_off: 0,
    by_domicile: { ABE40: { eligible: 2 }, '(none)': { eligible: 1 }, roc5: { eligible: 1 } }, by_operator: { TUZR: {}, KNXP: {}, '(other)': {} },
    tokensWithoutRows: [],
  };
  const COV = {
    ok: true, pass: PASS, reconcileOk: true,
    groups: { detectedHeld: 0, queued: 3, active: 1, scheduled: 1, waiting: 0, review: 1, deferredAi: 2, paused: 0, failed: 0 },
    queue: { oldestQueuedAgeMs: 3 * 3600000 + 5 * 60000, queueCoveragePct: 60, processingRatePerHour: 1.5 },
    ai: { callsToday: 7, cap: 48, p50Ms: 1200, p95Ms: 4000, failureRate: 0.125, notYetAi: 4, noAiConclusion: 2 },
    sources: { aap_live: { ok: 3, not_warm: 1, auth: 0, cache_only: 2, rate_limited: 0 } },
  };

  it('coverage tile model: pass counts, groups, queue, AI and the clickable tiles', () => {
    const tiles = L.coverageTiles(COV);
    const by = Object.fromEntries(tiles.map((t) => [t.key, t]));
    expect(by.eligible).toMatchObject({ label: 'Power units monitored', value: '9' });
    expect(by.down_eligible).toMatchObject({ label: 'OOS detected', value: '6' });
    expect(by.case_open.value).toBe('5');
    expect(by.queued.value).toBe('3');
    expect(by.type_unknown).toMatchObject({ value: '1', link: { view: 'units', filter: { coverage: 'type_unknown' } } });
    expect(by.type_conflict.link).toEqual({ view: 'units', filter: { coverage: 'type_conflict' } });
    expect(by.notYetAi).toMatchObject({ value: '4', link: { view: 'cases', filter: { aiPending: true } } });
    expect(by.oldestQueued.value).toBe('3 h 5 min');
    expect(by.queueCoveragePct.value).toBe('60%');
    expect(by.processingRatePerHour.value).toBe('1.5');
    expect(by.aiToday.value).toBe('7 / 48');
    expect(by.aiLatency.value).toBe('1200 / 4000 ms');
    expect(by.aiFailureRate.value).toBe('13%');
    expect(by.noAiConclusion.value).toBe('2');
    for (const t of tiles) expect(typeof t.value).toBe('string');
    expect(L.coverageTiles({ ok: true, enabled: false })).toEqual([]);
    expect(L.coverageTiles(null)).toEqual([]);
    expect(L.sourceRows(COV, { aap_live: 'HEALTHY' })).toEqual([{ source: 'aap_live', ok: '3', not_warm: '1', auth: '0', cache_only: '2', rate_limited: '0', authState: 'HEALTHY' }]);
  });

  it('reconcile (red) and authorized-scope (amber) banners', () => {
    expect(L.reconcileBanner(COV)).toBe(null);
    const bad = Object.assign({}, COV, { reconcileOk: false, pass: Object.assign({}, PASS, { eligible: 8, case_open: 3 }) });
    expect(L.reconcileBanner(bad)).toMatchObject({ tone: 'bad', rowsDiff: 1, downDiff: 2 });
    expect(L.reconcileBanner(bad).text).toMatch(/by 1, and down power units differ from the coverage buckets by 2/);
    expect(L.scopeBanner(COV)).toBe(null);
    expect(L.scopeBanner(Object.assign({}, COV, { pass: Object.assign({}, PASS, { tokensWithoutRows: ['ZZZ9', 'QQQ1'] }) })))
      .toEqual({ tone: 'warn', text: 'Authorized scope tokens with no synced units: ZZZ9, QQQ1' });
  });

  it('filter model and cases query: dropdown values from the pass groups; empty values dropped; state wins over group', () => {
    const fm = L.filterModel(COV);
    expect(fm.domicileOptions).toEqual(['ABE40', 'ROC5']);
    expect(fm.scacOptions).toEqual(['KNXP', 'TUZR']);
    expect(fm.groups.map((g) => g[0])).toEqual(['queued', 'reasoning', 'monitoring', 'waiting', 'review', 'resolved', 'paused', 'failed']);
    expect(L.filterModel(null).domicileOptions).toEqual([]);
    expect(L.casesQuery({ state: '', group: 'waiting', carrier: ' TUZR ', downtimeMin: '3', downtimeMax: '', priorityMin: '50', aiPending: true, tier: 'complex', sort: 'downtime' }, { limit: 50, offset: 0 }))
      .toEqual({ group: 'waiting', carrier: 'TUZR', downtimeMin: 3, priorityMin: 50, aiPending: true, tier: 'complex', sort: 'downtime', limit: 50, offset: 0 });
    expect(L.casesQuery({ state: 'QUEUED', group: 'queued', priorityMin: '1.5', aiPending: false })).toEqual({ state: 'QUEUED' });
    expect(L.unitRow({ unit_id: 'UK600', eligibility: 'TYPE_UNKNOWN', coverage: 'type_unknown', reason: 'unknown equipment type', is_down: 1 }))
      .toMatchObject({ unit: 'UK600', coverage: 'type_unknown', reason: 'unknown equipment type', down: 'down', caseId: '' });
    expect(L.scopeFilterPatch({ domiciles: 'abe40, roc5\nABE40', carriers: 'Swift Leasing', scacs: 'tuzr', vendors: '', units: 'b13014' }))
      .toEqual({ scope: { filter: { domiciles: ['ABE40', 'ROC5'], carriers: ['Swift Leasing'], scacs: ['TUZR'], vendors: [], units: ['B13014'] } } });
  });

  const STEPS = [
    { step_id: 's1', run_id: 'r1', seq: 1, turn: 0, kind: 'tool', tool: 'existing_timeline', args_json: '{"unit":"322283"}', status: 'ok', code: null, why: 'preload', summary_json: JSON.stringify({ count: 1, evidenceIds: ['ev_t'], newestObservedAt: null, structured: [] }), live: 0, reused_step_id: null, ai_latency_ms: null, ai_lane: null, started_at: 1, ms: 3 },
    { step_id: 's2', run_id: 'r1', seq: 2, turn: 1, kind: 'model', tool: null, args_json: null, status: 'ok', code: null, why: null, summary_json: JSON.stringify({ decision: 'request_tools', tools: 2 }), live: 0, reused_step_id: null, ai_latency_ms: 900, ai_lane: 'isolated', started_at: 2, ms: 905 },
    { step_id: 's3', run_id: 'r1', seq: 3, turn: 1, kind: 'tool', tool: 'decisiv_activity', args_json: '{}', status: 'ok', code: null, why: 'check the stage ' + XSS, summary_json: JSON.stringify({ count: 2, evidenceIds: ['ev_s', 'ev_u'], newestObservedAt: Date.UTC(2026, 10, 20, 12), structured: [{ field: 'stage', value: 'x'.repeat(200) }] }), live: 1, reused_step_id: null, ai_latency_ms: null, ai_lane: null, started_at: 3, ms: 40 },
    { step_id: 's4', run_id: 'r1', seq: 4, turn: 2, kind: 'tool', tool: 'aap_comments', args_json: '{}', status: 'reused', code: null, why: 'again', summary_json: '{"count":0}', live: 0, reused_step_id: 's0', ai_latency_ms: null, ai_lane: null, started_at: 4, ms: 0 },
    { step_id: 's5', run_id: 'r1', seq: 5, turn: 3, kind: 'final', tool: null, args_json: null, status: 'final', code: null, why: null, summary_json: null, live: 0, reused_step_id: null, ai_latency_ms: null, ai_lane: null, started_at: 5, ms: 1 },
  ];
  const FIND = {
    ev_s: { evidence_id: 'ev_s', source: 'decisiv', field: 'stage', value_text: 'ready', trust: 'structured' },
    ev_u: { evidence_id: 'ev_u', source: 'decisiv', field: 'note', value_text: XSS, trust: 'untrusted_text' },
  };

  it('traceRows: no prompt / model-text field, collapsed untrusted text, markers, uncertain row for a conflict', () => {
    const output = { summary: 'Down at the dealer.', confirmedFacts: [{ statement: 'fact' }], missingInfo: [], conflicts: [{ field: 'repairStatus', note: 'cache says repair, live says ready', evidenceIds: ['ev_s'] }], nextReviewInHours: 12 };
    const rows = L.traceRows(STEPS, FIND, { case: { unit_id: '322283', state: 'MONITORING' }, output, memory: { openQuestions: [{ question: 'Is the turbo in?' }] } });
    expect(rows.map((r) => r.kind)).toEqual(['start', 'tool', 'model', 'tool', 'tool', 'final', 'final', 'uncertain']);
    const banned = /prompt|raw|reasoning|thought|model_text|modelText|response/i;
    for (const r of rows) for (const k of Object.keys(r)) expect(banned.test(k), k).toBe(false);
    expect(JSON.stringify(rows)).not.toMatch(/"prompt"/);
    const model = rows[2];
    expect(model).toMatchObject({ label: 'AI turn', summary: 'decision: request_tools · 2 tool requests', marker: 'lane isolated', ms: '900 ms', why: '' });
    const dec = rows[3];
    expect(dec).toMatchObject({ label: 'decisiv_activity', marker: 'live', turn: '1' });
    expect(dec.why).toContain(XSS);   // a plain string; the view sets it with textContent
    expect(dec.values[0].length).toBeLessThanOrEqual(80);
    expect(dec.chips[0]).toMatchObject({ evidenceId: 'ev_s', untrusted: false, value: 'stage: ready' });
    expect(dec.chips[1]).toMatchObject({ evidenceId: 'ev_u', untrusted: true, collapsed: 'decisiv · ' + XSS.length + ' chars', text: XSS });
    expect(dec.chips[1].collapsed).not.toContain('<');
    expect(rows[4]).toMatchObject({ marker: 'reused', status: { className: 'ap-badge ap-badge--mute' } });
    expect(rows[1].marker).toBe('cached');
    const fin = rows.find((r) => r.kind === 'final' && r.label === 'Conclusion');
    expect(fin).toMatchObject({ text: 'Down at the dealer.', nextReview: 'Next review in 12 h' });
    const unc = rows[rows.length - 1];
    expect(unc.items).toEqual(['Open question: Is the turbo in?', 'Conflict: repairStatus — cache says repair, live says ready']);
    expect(L.traceRows([], {}, {}).length).toBe(0);
  });

  it('deep button enablement and the V2 code messages', () => {
    const run = { runState: 'running' };
    for (const s of ['MONITORING', 'RECOMMENDATION_READY', 'QUEUED', 'NEEDS_REVIEW', 'WAITING_FOR_DATA', 'FAILED']) expect(L.deepButton({ state: s }, run).disabled, s).toBe(false);
    for (const s of ['RESOLVED', 'PAUSED', 'INVESTIGATING', 'ANALYZING']) expect(L.deepButton({ state: s }, run).disabled, s).toBe(true);
    expect(L.deepButton({ state: 'MONITORING' }, { runState: 'paused' })).toEqual({ disabled: true, hint: 'Autopilot is paused.' });
    expect(L.deepButton({ state: 'MONITORING' }, null).disabled).toBe(true);
    for (const code of ['NOT_RUNNING', 'CASE_BUSY', 'LOCKED_V2']) expect(L.codeMessage(code)).not.toMatch(/^Error:/);
    expect(L.PROPOSAL_BADGE).toBe('Proposal — not published to the unit timeline');
    expect(L.proposalRows([{ event_date: '11/18', kind: 'vendor_update', source: 'decisiv', description: XSS }])).toEqual([{ date: '11/18', kind: 'vendor_update', source: 'decisiv', description: XSS, badge: 'Proposal — not published to the unit timeline' }]);
    const rr = Object.fromEntries(L.recordRows({ root_cause: null, confidence: 0.5, days_down: 4.6 }));
    expect(rr).toMatchObject({ 'Root cause': '—', Confidence: '0.50', 'Days down': '4' });
  });
});

describe('Vendor follow-up logic (§B13)', () => {
  const FU = (o) => Object.assign({ followup_id: 'fu_' + '0'.repeat(16), unit_id: 'U100', case_id: null, action: 'updateRequest', template: 'STATUS_CHECK',
    status: 'pending', why: ['template rule 5'], asks: [{ key: 'ON_TRACK', text: 'CONFIRM REPAIR STILL ON TRACK FOR 12/10 ETR' }], facts: { etr: '2026-12-10' } }, o);

  it('followUpItems: pending first (stable), titles, labels, preview mode and buttons per action and status', () => {
    const items = L.followUpItems([
      FU({ followup_id: 'a', status: 'shadow' }),
      FU({ followup_id: 'b', action: 'proposalText' }),
      FU({ followup_id: 'c', status: 'watching' }),
      FU({ followup_id: 'd', action: 'offsiteUpdate', template: 'OFFSITE_UPDATE', judge_decision: 'send', judge_reason: XSS }),
      FU({ followup_id: 'e', action: 'completeFlag', template: 'COMPLETE_FLAG' }),
      FU({ followup_id: 'f', action: 'updateRequestRelay' }),
      null,
    ]);
    expect(items.map((m) => m.id)).toEqual(['b', 'd', 'e', 'f', 'a', 'c']);
    const by = Object.fromEntries(items.map((m) => [m.id, m]));
    expect(by.b).toMatchObject({ title: 'Proposal text — STATUS CHECK', label: L.FOLLOW_UP_PROPOSAL_LABEL, preview: 'proposal',
      buttons: { decisiv: false, relay: false, dismiss: true } });
    expect(L.FOLLOW_UP_PROPOSAL_LABEL).toBe('Proposal — no Relay Garage work order; copy it into the vendor\'s portal or call');
    expect(by.d).toMatchObject({ title: 'Offsite Update (Relay comment)', preview: null, ai: 'AI: send — ' + XSS, buttons: { decisiv: false, relay: true, dismiss: true } });
    expect(by.e.buttons).toEqual({ decisiv: false, dtna: false, relay: false, dismiss: false, mcs: false, escalate: false });
    expect(by.f).toMatchObject({ preview: 'relay', buttons: { relay: true, dismiss: true } });
    expect(by.a).toMatchObject({ shadow: true, label: 'Shadow — would stage', buttons: { decisiv: false, relay: false, dismiss: false } });
    expect(by.c.buttons.decisiv).toBe(false);
    expect(L.followUpItems([FU()])[0]).toMatchObject({ title: 'Dealer request (Decisiv reply) — STATUS CHECK', preview: 'dealer', why: ['template rule 5'],
      buttons: { decisiv: true, relay: false, dismiss: true } });
    expect(L.followUpItems(null)).toEqual([]);
    expect(L.FOLLOW_UP_BLOCK_TITLE).toBe('Vendor follow-up (requires approval — not executed by Autopilot)');
  });

  it('repair timeline §16 / MF-3: arrival items have labels, buttons, preview, Staged tab, card kinds and recipients', () => {
    const ARR = new Date(2026, 10, 27, 14, 5).getTime();
    const [ro, dn] = L.followUpItems([
      FU({ followup_id: 'r', action: 'arrivalOffsiteUpdate', template: 'OFFSITE_UPDATE', asks: [], facts: { arrivedAt: ARR, stageLabel: 'IN REPAIR' } }),
      FU({ followup_id: 'n', action: 'arrivalDealerNote', template: 'STATUS_CHECK', facts: { arrivedAt: ARR } }),
    ]);
    expect(ro).toMatchObject({ title: 'Arrival update (Relay comment)', preview: null, buttons: { decisiv: false, dtna: false, relay: true, dismiss: true } });
    expect(dn).toMatchObject({ title: 'Arrival note (Decisiv reply)', preview: 'dealer', buttons: { decisiv: true, dtna: false, relay: false, dismiss: true } });
    expect(L.followUpItems([FU({ action: 'arrivalOffsiteUpdate', status: 'shadow' })])[0].buttons).toEqual({ decisiv: false, dtna: false, relay: false, dismiss: false, mcs: false, escalate: false });
    expect(L.STAGED_ACTIONS).toEqual(expect.arrayContaining(['arrivalOffsiteUpdate', 'arrivalDealerNote']));
    expect(L.CARD_KINDS.arrivalOffsiteUpdate.key).toBe('relay');
    expect(L.CARD_KINDS.arrivalDealerNote.key).toBe('update');
    expect(L.recipientLabel('arrivalOffsiteUpdate', {})).toBe('Relay WR comment');
    expect(L.recipientLabel('arrivalDealerNote', {})).toBe('Dealer (Decisiv thread)');
    expect(L.arrivalFactLine(ARR)).toBe('UNIT ARRIVED 11/27 2:05 PM PER GPS');
    expect(L.arrivalFactLine(null)).toBe('');
    const card = L.cardModel(ro.item, null, {});
    expect(card.kind).toEqual(L.CARD_KINDS.arrivalOffsiteUpdate);
    expect(card.text.split('\n').pop()).toBe('UNIT ARRIVED 11/27 2:05 PM PER GPS');
    expect(card.text.startsWith(L.offsiteSummaryText(ro.item.facts))).toBe(true);
    expect(L.cardModel(dn.item, null, {})).toMatchObject({ preview: 'dealer', text: '', recipient: 'Dealer (Decisiv thread)' });
    expect(L.FU_ACTION_LABELS.arrivalOffsiteUpdate).toBe('Arrival update (Relay comment)');
  });

  it('FEAT-4 item 7: arrivalRequest previews, buttons and recipient follow its routed refMode', () => {
    const mk = (ref) => L.followUpItems([FU({ followup_id: 'q', action: 'arrivalRequest', template: 'ARRIVAL_DIAG_ETA', ref })])[0];
    expect(mk({ refMode: 'relay', vendor: 'Amerit', vendorSync: 'vendor_system' })).toMatchObject({ title: 'Arrival request (diagnosis ETA)', preview: 'relay',
      buttons: { decisiv: false, dtna: false, relay: true, dismiss: true } });
    expect(mk({ refMode: 'dealer' })).toMatchObject({ preview: 'dealer', buttons: { decisiv: true, dtna: false, relay: false } });
    expect(mk({ refMode: 'dtna', dtnaCaseId: '500AbCdEfGhIjKlMnO' })).toMatchObject({ preview: 'dtna', buttons: { decisiv: false, dtna: true, relay: false } });
    expect(mk({ refMode: 'proposal' })).toMatchObject({ preview: 'proposal', label: L.FOLLOW_UP_PROPOSAL_LABEL, buttons: { decisiv: false, dtna: false, relay: false, dismiss: true } });
    expect(L.recipientLabel('arrivalRequest', { action: 'arrivalRequest', ref: { refMode: 'relay', vendor: 'Amerit', vendorSync: 'vendor_system' } }))
      .toBe('Amerit · Relay Garage comment (vendor-visible) · also synced to vendor system');
    expect(L.recipientLabel('arrivalRequest', { action: 'arrivalRequest', ref: { refMode: 'dealer' } })).toBe('Dealer (Decisiv thread)');
    expect(L.recipientLabel('arrivalRequest', { action: 'arrivalRequest', ref: { refMode: 'proposal' } })).toBe('Dealer portal or phone (no Relay Garage work order)');
    expect(L.CARD_KINDS.arrivalRequest).toEqual({ key: 'update', tag: '📍 Arrival request' });
    expect(L.STAGED_ACTIONS).toEqual(expect.arrayContaining(['arrivalRequest', 'arrivalOffsiteUpdate', 'arrivalDealerNote']));
  });

  it('FEAT-3 item 6: towCheck is an internal card at the nudge and a vendor-visible Relay comment on the tow WR at the breach', () => {
    expect(L.CARD_KINDS.towCheck).toEqual({ key: 'relay', tag: '🚚 Tow check' });
    expect(L.FU_ACTION_LABELS.towCheck).toBe('Tow check');
    expect(L.STAGED_ACTIONS).toContain('towCheck');
    expect(L.GATE_SENTENCES.TOW_WO).toBeTruthy();
    const created = new Date(2026, 10, 27, 14, 5).getTime();
    const facts = { unit: 'U321908', towWrId: 'tow-1', towFrom: 'ABE40', towTo: 'MIMY01', towDirection: 'yard-to-yard', towCreatedAt: created, towHours: 21 };
    const nudge = FU({ action: 'towCheck', template: 'TOW_CHECK', asks: [], why: ['tow WR created 11/27 2:05 PM, 21 h ago, no pickup/completion seen'],
      facts, ref: { refMode: 'internal', wrId: 'tow-1', vendor: 'FLEETNET' } });
    const [ni] = L.followUpItems([nudge]);
    expect(ni).toMatchObject({ title: 'Tow check', preview: null, buttons: { decisiv: false, dtna: false, relay: false, dismiss: true } });
    const nc = L.cardModel(nudge, null, {});
    expect(nc.kind.tag).toBe('🚚 Tow check');
    expect(nc.recipient).toBe('You (internal tow check, nothing is sent)');
    expect(nc.text).toBe('🚚 TOW U321908 ABE40 → MIMY01 (yard-to-yard): WR created 11/27 2:05 PM, 21 h ago, no pickup/completion seen');
    expect(nc.textLabel).toMatch(/nothing is sent/);
    const breach = FU({ action: 'towCheck', template: 'TOW_CHECK', escalate: true, escalate_reason: 'tow_overdue',
      asks: [{ key: 'CURRENT_STATUS', text: 'PLEASE CONFIRM TOW ETA / PICKUP STATUS' }], facts: Object.assign({}, facts, { towHours: 25 }),
      ref: { refMode: 'relay', wrId: 'tow-1', vendorSync: 'vendor_system', vendor: 'FLEETNET' } });
    const [bi] = L.followUpItems([breach]);
    expect(bi).toMatchObject({ preview: 'relay', buttons: { relay: true, dismiss: true, decisiv: false } });
    const bc = L.cardModel(breach, null, {});
    expect(bc.recipient).toBe('FLEETNET · Relay Garage comment on the tow WR (vendor-visible) · also synced to vendor system');
    expect(bc.text).toBe('');
    expect(L.recipientLabel('towCheck', Object.assign({}, breach, { ref: { refMode: 'relay', wrId: 'tow-1', vendorSync: 'rg_only', vendor: 'FLEETNET' } })))
      .toBe('FLEETNET · Relay Garage comment on the tow WR (vendor-visible) · Relay Garage only');
    expect(L.stagedEntries({ ok: true, enabled: true, items: [nudge], recent: [], gates: [] })).toHaveLength(1);
  });

  it('FEAT-2: decisionNeeded card is "🧭 Decision needed (internal)", never "Dealer asked"; dealerQuestion keeps its label', () => {
    expect(L.CARD_KINDS.decisionNeeded).toEqual({ key: 'question', tag: '🧭 Decision needed (internal)' });
    expect(L.CARD_KINDS.dealerQuestion.tag).toBe('❓ Dealer asked us');
    expect(L.FU_ACTION_LABELS.decisionNeeded).toBe('Decision needed (internal)');
    const dn = FU({ followup_id: 'fu_' + '1'.repeat(16), unit_id: 'U321908', action: 'decisionNeeded', template: 'JUSTME_QUESTION', asks: [],
      why: ['canonical decision_required (no vendor message)'], note_at: 0,
      facts: { unit: 'U321908', dealerName: 'Example Truck Center', askedSide: 'internal', stageLabel: 'IN REPAIR' } });
    const [item] = L.followUpItems([dn]);
    expect(item).toMatchObject({ title: 'Decision needed (internal)', preview: null, buttons: { decisiv: false, dtna: false, relay: false, dismiss: true } });
    const gate = { unit: 'U321908', gate: 'WE_OWE_DECISION' };
    const card = L.cardModel(dn, gate, {});
    expect(card.kind.tag).toBe('🧭 Decision needed (internal)');
    expect(card.recipient).toBe('You (internal, not sent or DM\'d)');
    expect(card.text.split('\n')[0]).toBe('❓ *U321908* · Decision needed (internal): "‹question from the case summary›"');
    expect(card.text).not.toMatch(/asked/);
    expect(card.why).toEqual(['The case summary flags a decision for us, but no vendor-visible message asks for it.']);
    expect(card.buttons.answer).toBe(true);
    // Needs You: the unit's WE_OWE gate picks up the decisionNeeded row instead of a gate-only "Dealer asked us" card.
    const entries = L.needsYouEntries({ ok: true, enabled: true, items: [Object.assign({}, dn, { staged_at: 1 })], recent: [], gates: [gate] });
    expect(entries).toHaveLength(1);
    expect(entries[0].row.action).toBe('decisionNeeded');
    // dmPreviewText by side: vendor / dealer / oem -> "<dealer> asked"; internal -> "Decision needed (internal)".
    for (const side of ['dealer', 'oem']) {
      expect(L.dmPreviewText({ unit_id: 'B1', action: 'dealerQuestion', facts: { unit: 'B1', dealerName: 'Example Dealer', askedSide: side } }).split('\n')[0])
        .toBe('❓ *B1* · Example Dealer asked: "‹question from the dealer thread›"');
    }
    // A vendor question names the vendor (askedBy), never the dealer.
    expect(L.dmPreviewText({ unit_id: 'B1', action: 'dealerQuestion', facts: { unit: 'B1', dealerName: 'Example Dealer', askedSide: 'vendor', askedBy: 'COX' } }).split('\n')[0])
      .toBe('❓ *B1* · COX asked: "‹question from the dealer thread›"');
    expect(L.dmPreviewText({ unit_id: 'B1', action: 'dealerQuestion', facts: { unit: 'B1', dealerName: 'Example Dealer', askedSide: 'vendor' } }).split('\n')[0])
      .toBe('❓ *B1* · Vendor asked: "‹question from the dealer thread›"');
    // Gate-only card (decisionNeeded mode off): gateDetail decision_needed renders the internal decision, not "Dealer asked us".
    const gOnly = L.cardModel(null, { unit: 'U321908', gate: 'WE_OWE_DECISION', gateDetail: 'decision_needed' }, {});
    expect(gOnly).toMatchObject({ action: 'decisionNeeded', kind: { tag: '🧭 Decision needed (internal)' } });
    expect(gOnly.text.split('\n')[0]).toBe('❓ *U321908* · Decision needed (internal): "‹question from the case summary›"');
    expect(L.cardModel(null, { unit: 'U1', gate: 'WE_OWE_REPLY' }, {}).kind.tag).toBe('❓ Dealer asked us');
    expect(L.dmPreviewText({ unit_id: 'B1', action: 'dealerQuestion', facts: { unit: 'B1', askedSide: 'internal' } }).split('\n')[0])
      .toBe('❓ *B1* · Decision needed (internal): "‹question from the case summary›"');
    expect(L.whySentence('vendor comment asks us')).toBe('The vendor\'s latest Relay comment asks us a question.');
    expect(L.whySentence('canonical reply_to_vendor (no vendor message)')).toBe('The case summary flags a reply for us, but no vendor-visible message asks for it.');
  });

  it('FEAT-1: updateRequestRelay recipient names the vendor and whether the comment also reaches the vendor system; proposal label', () => {
    expect(L.recipientLabel('updateRequestRelay', { ref: { refMode: 'relay', vendor: 'Amerit', vendorSync: 'vendor_system' } }))
      .toBe('Amerit · Relay Garage comment (vendor-visible) · also synced to vendor system');
    expect(L.recipientLabel('updateRequestRelay', { ref: { refMode: 'relay', vendor: 'CEI (CEI)', vendorSync: 'rg_only' } }))
      .toBe('CEI (CEI) · Relay Garage comment (vendor-visible) · Relay Garage only');
    expect(L.recipientLabel('updateRequestRelay', { ref: { refMode: 'relay' } })).toBe('Relay Garage comment (vendor-visible) · Relay Garage only');
    expect(L.recipientLabel('updateRequestRelay', {})).toBe('Relay Garage comment (vendor-visible) · Relay Garage only');
    expect(L.recipientLabel('proposalText', {})).toBe('Dealer portal or phone (no Relay Garage work order)');
    expect(L.recipientLabel('offsiteUpdate', {})).toBe('Relay WR comment');
    const [m] = L.followUpItems([{ followup_id: 'fu_00000000000000r1', unit_id: '521008', action: 'updateRequestRelay', template: 'STATUS_CHECK',
      status: 'pending', facts: { unit: '521008' }, ref: { refMode: 'relay', vendor: 'Amerit', vendorSync: 'vendor_system' } }]);
    expect(m).toMatchObject({ preview: 'relay', buttons: { relay: true, decisiv: false, dtna: false } });
    expect(L.cardModel(m.item, null, {}).recipient).toBe('Amerit · Relay Garage comment (vendor-visible) · also synced to vendor system');
  });

  it('watchLine: commitment wait with weekday, watching with ETR and next check, none without a watch', () => {
    const due = new Date(2026, 11, 3, 20, 0).getTime();   // Thu 12/03
    expect(L.watchLine({ gate: 'COMMITMENT_PENDING', watch: { reason: 'COMMITMENT_PENDING', revisitAt: due } })).toBe('⏳ Waiting: dealer said they would update Thu 12/03');
    const next = new Date(2026, 11, 1, 9, 0).getTime();
    expect(L.watchLine({ gate: 'FAR_ETR_QUIET', watch: { reason: 'FAR_ETR_QUIET', revisitAt: next } }, { etr: '2026-12-10' })).toBe('👀 Watching: ETR 12/10, next check 12/01');
    expect(L.watchLine({ gate: 'DEALER_FRESH', watch: { reason: 'DEALER_FRESH', revisitAt: next } })).toBe('👀 Watching: next check 12/01');
    expect(L.watchLine({ gate: 'NOT_OFFSITE', watch: null })).toBe('');
    expect(L.watchLine(null)).toBe('');
  });

  it('completeFlagText per dealer / AAP', () => {
    expect(L.completeFlagText({ facts: { readyAt: '2026-11-27', readySource: 'dealer' } })).toBe('✅ REPAIR COMPLETE PER DEALER 11/27 · ⚠ AAP STILL UNAVAILABLE, FLIP TO ACTIVE');
    expect(L.completeFlagText({ facts: { readyAt: null, readySource: 'aap' } })).toBe('✅ REPAIR COMPLETE PER AAP · ⚠ AAP STILL UNAVAILABLE, FLIP TO ACTIVE');
  });

  it('GATE_SENTENCES covers every gate code plus STAGED; findingsSections adds the superseded suffix only with a gate', () => {
    for (const g of ['NOT_OFFSITE', 'NO_EPISODE_EVIDENCE', 'WE_OWE_REPLY', 'WE_OWE_DECISION', 'WE_OWE_APPROVAL', 'REPAIR_COMPLETE', 'RECORD_READY_UNVERIFIED',
      'NO_REPLY_REF', 'DEALER_FRESH', 'FAR_ETR_QUIET', 'COMMITMENT_PENDING', 'DUPLICATE_PENDING', 'DISMISSED', 'ANSWERED', 'OUR_NOTE_COOLDOWN', 'NOTHING_DUE',
      'NO_NEW_OFFSITE_FACTS', 'RELAY_CURRENT', 'AWAITING_TOW']) expect(L.GATE_SENTENCES[g], g).toBeTruthy();
    expect(L.GATE_SENTENCES.STAGED).toBe('a Vendor follow-up item is staged below');
    expect(L.gateSentence('AWAITING_TOW')).toBe('the unit is waiting on the tow to the dealer');
    const rec = { actionsRequiringApproval: [{ action: 'Ask the dealer for an ETR', actionClass: 'vendor_follow_up' }, { action: 'Approve estimate', actionClass: 'estimate_approval' }] };
    expect(L.findingsSections(rec)[4].items).toEqual(['Ask the dealer for an ETR', 'Approve estimate']);
    expect(L.findingsSections(rec, { followUpGate: null })[4].items).toEqual(['Ask the dealer for an ETR', 'Approve estimate']);
    expect(L.findingsSections(rec, { followUpGate: { gate: null } })[4].items[0])
      .toBe('Ask the dealer for an ETR (superseded by Vendor follow-up: a Vendor follow-up item is staged below)');
    expect(L.findingsSections(rec, { followUpGate: { gate: 'COMMITMENT_PENDING' } })[4].items)
      .toEqual(['Ask the dealer for an ETR (superseded by Vendor follow-up: the dealer said they would update by a set time)', 'Approve estimate']);
  });

  it('groupCasesForList: follow-up-pending cases first on the loaded page, order kept in each group', () => {
    const page = [{ case_id: 'a' }, { case_id: 'b', followUpPending: 'updateRequest' }, { case_id: 'c' }, { case_id: 'd', followUpPending: 'offsiteUpdate' }];
    expect(L.groupCasesForList(page).map((c) => c.case_id)).toEqual(['b', 'd', 'a', 'c']);
    expect(L.groupCasesForList(null)).toEqual([]);
  });

  it('status line and read-only modes line', () => {
    expect(L.followUpStatusLine({ followUp: { enabled: true, downEvaluated: 28, pendingNoCase: 3 } })).toBe('Follow-up: 28 down units evaluated · 3 pending without a case');
    expect(L.followUpStatusLine({})).toBe('');
    expect(L.followUpModesText({ config: { followUp: { actions: { offsiteUpdate: { mode: 'approval' }, updateRequestRelay: { mode: 'off' } } } } }))
      .toBe('Follow-up modes: offsiteUpdate approval · updateRequestRelay off');
  });
});

describe('autopilot-api wrapper', () => {
  it('resolves UNAVAILABLE when window.autopilot is missing', async () => {
    const prev = globalThis.window.autopilot;
    delete globalThis.window.autopilot;
    expect(await apiMod.autopilotApi.status()).toEqual({ ok: false, code: 'UNAVAILABLE' });
    for (const k of ['coverage', 'units', 'deepInvestigate']) expect(await apiMod.autopilotApi[k]('ap_0123456789abcdef')).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(typeof apiMod.autopilotApi.onChanged(() => {})).toBe('function');
    globalThis.window.autopilot = { status: vi.fn(async () => ({ ok: true })) };
    expect(await apiMod.autopilotApi.status()).toEqual({ ok: true });
    globalThis.window.autopilot = prev;
  });
});

describe('the view in a fake DOM', () => {
  function fakeApi(over) {
    const status = { ok: true, enabled: true, runState: 'running', supervisorEnabled: true, supervisorEnvOverride: null, config: { features: { liveReads: true }, scope: { domicile: 'ABE40', units: ['B13014'], allUnits: false }, oosDays: 3, maxCasesPerTick: 1, intervalMs: 300000, dailyCap: 48 }, counts: { open: 1, byState: { RECOMMENDATION_READY: 1 }, byDomicile: { ROC5: 1 }, etaOverdue: 0, needsReview: 0, auth: 0 }, scope: { unitsNotInFleet: [], fleetDown: 3 }, ai: {}, resources: {} };
    const kase = { case_id: 'ap_0123456789abcdef', unit_id: 'B13014', domicile: 'ROC5', state: 'RECOMMENDATION_READY', primary_reason: 'DWELL_EXCEEDED', days_down: 71.2, priority: 50, reasons: [{ code: 'DWELL_EXCEEDED' }], ai_findings: { summary: XSS, confirmedFacts: [{ statement: XSS }] }, recommendation: { recommendedActions: [], actionsRequiringApproval: [] } };
    const findings = [{ evidence_id: 'ev_x', source: 'email', field: 'note', value_text: XSS, retrieved_at: 1, freshness: 'UNKNOWN', confidence: 0.5, trust: 'untrusted_text' }];
    const steps = [{ step_id: 's1', run_id: 'r1', seq: 1, turn: 1, kind: 'tool', tool: 'outlook_evidence', status: 'ok', why: 'mail', summary_json: JSON.stringify({ count: 1, evidenceIds: ['ev_x'] }), live: 0, ms: 2 }];
    const coverage = { ok: true, reconcileOk: false, pass: { fleet_rows: 3, eligible: 1, down_eligible: 1, case_open: 0, tokensWithoutRows: ['ZZZ9'], by_domicile: { ROC5: {} }, by_operator: {} }, groups: { queued: 1 }, queue: {}, ai: {}, sources: {} };
    return Object.assign({
      status: vi.fn(async () => status),
      coverage: vi.fn(async () => coverage),
      units: vi.fn(async () => ({ ok: true, total: 1, items: [{ unit_id: 'UK600', eligibility: 'TYPE_UNKNOWN', coverage: 'type_unknown', reason: 'unknown equipment type' }] })),
      deepInvestigate: vi.fn(async () => ({ ok: false, code: 'CASE_BUSY' })),
      cases: vi.fn(async () => ({ ok: true, total: 1, items: [kase] })),
      getCase: vi.fn(async () => ({ ok: true, case: kase, runs: [{ plan: [{ source: 'aap_cache', status: 'cache', why: XSS }] }], findings, conflicts: {}, events: [{ at: 1, kind: 'transition', to_state: 'QUEUED', reason_code: XSS }], eventsTotal: 1,
        steps, proposals: [{ event_date: '11/18', kind: 'note', source: 'email', description: XSS }], record: { root_cause: null }, memory: { openQuestions: [] } })),
      setConfig: vi.fn(async () => ({ ok: true })),
      control: vi.fn(async () => ({ ok: true })),
      review: vi.fn(async () => ({ ok: true })),
      harnessRun: vi.fn(async () => ({ ok: true })),
      onChanged: vi.fn(() => () => {}),
    }, over || {});
  }

  it('self-registers a hidden #view-autopilot, a tab, #ap-styles once, and renders data with textContent only', async () => {
    view._resetForTests();
    const { document } = createExtDom();
    const bus = createBus();
    const addTab = vi.fn();
    const mount = new ExtElement('views-mount', 'div', null);
    const api = fakeApi();
    const h = view.init(mount, { bus, addTab, api, document, window: { confirm: () => false } });
    expect(h.root.id).toBe('view-autopilot');
    expect(h.root.style.display).toBe('none');
    expect(addTab).toHaveBeenCalledWith({ key: 'autopilot', view: 'autopilot', label: 'Autopilot', icon: '🛰️' });
    expect(document.head.querySelectorAll('#ap-styles').length).toBe(1);
    expect(api.status).not.toHaveBeenCalled();   // no polling while hidden

    bus.emit('ui:view-change', { to: 'autopilot' });
    await flush();
    expect(h.root.style.display).toBe('flex');
    expect(api.status).toHaveBeenCalled();
    expect(api.onChanged).toHaveBeenCalledTimes(1);
    const row = h.root.querySelector('[data-case="ap_0123456789abcdef"]') || walk(h.root).find((n) => n.getAttribute && n.getAttribute('data-case') === 'ap_0123456789abcdef');
    expect(row).toBeTruthy();
    row.click();
    await flush();
    expect(api.getCase).toHaveBeenCalledWith('ap_0123456789abcdef', { eventsOffset: 0 });

    const nodes = walk(h.root);
    const withXss = nodes.filter((n) => typeof n.textContent === 'string' && n.textContent.includes('<img'));
    expect(withXss.length).toBeGreaterThanOrEqual(4);   // evidence value, plan why, summary, confirmed fact, event
    expect(nodes.every((n) => !n.innerHTML)).toBe(true);
    expect(nodes.filter((n) => n.tagName === 'IMG').length).toBe(0);

    // V2: coverage on the status poll, both banners, the units list, proposals badge, trace collapse / expand, Deep investigate.
    expect(api.coverage).toHaveBeenCalled();
    expect(api.units).toHaveBeenCalled();
    const texts = nodes.map((n) => n.textContent);
    expect(texts.some((t) => typeof t === 'string' && t.startsWith('Coverage does not reconcile'))).toBe(true);
    expect(texts).toContain('Authorized scope tokens with no synced units: ZZZ9');
    expect(texts).toContain('type_unknown — unknown equipment type');
    expect(texts.filter((t) => t === 'Proposal — not published to the unit timeline').length).toBe(1);
    const collapsed = 'email · ' + XSS.length + ' chars';
    const body = nodes.find((n) => n.textContent === collapsed);
    expect(body).toBeTruthy();
    const expand = nodes.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Expand');
    expand.click();
    expect(body.textContent).toBe(XSS);
    const deep = nodes.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Deep investigate');
    expect(deep.disabled).toBeFalsy();
    deep.click();
    await flush();
    expect(api.deepInvestigate).toHaveBeenCalledWith('ap_0123456789abcdef');
    expect(walk(h.root).some((n) => n.textContent === 'The case is being investigated right now; try again when the run ends.')).toBe(true);
    expect(walk(h.root).filter((n) => n.tagName === 'IMG').length).toBe(0);

    // Locked write toggles are disabled with "Not available in V2 (shadow mode)".
    const locked = nodes.filter((n) => n.textContent === 'Not available in V2 (shadow mode)');
    expect(locked.length).toBe(9);

    bus.emit('ui:view-change', { to: 'settings' });
    expect(h.visible).toBe(true);
    bus.emit('ui:view-change', { to: 'fleet' });
    expect(h.visible).toBe(false);
    expect(h.root.style.display).toBe('none');
    expect(view.init(mount, { bus, addTab, api, document })).toBe(h);
  });

  it('Vendor follow-up block: drawer and unit panel share it; Open buttons reuse the existing openers; Dismiss; units filter; status line', async () => {
    view._resetForTests();
    const { document } = createExtDom();
    const bus = createBus();
    const mount = new ExtElement('views-mount', 'div', null);
    const WRID = '0a1b2c3d-1111-2222-3333-444455556666';
    const ROW = { equipmentId: 'B13014', workRequestId: WRID, offsiteShopEventUrl: 'https://paccarpg.decisiv.net/fleet/estimates/1000001' };
    const FUP = (o) => Object.assign({ unit_id: 'B13014', case_id: 'ap_0123456789abcdef', status: 'pending', why: ['template rule 5'], asks: [], confirmAsks: [],
      facts: { unit: 'B13014', dealerName: 'Example Truck Center', caseNo: '1000002', etr: '2026-12-10', stageLabel: 'Repair' }, repeat: null, commitment: null, escalate: false }, o);
    const followUps = [
      FUP({ followup_id: 'fu_aaaaaaaaaaaaaaa1', action: 'updateRequest', template: 'STATUS_CHECK', asks: [{ key: 'ON_TRACK', text: 'CONFIRM REPAIR STILL ON TRACK FOR 12/10 ETR' }] }),
      FUP({ followup_id: 'fu_aaaaaaaaaaaaaaa2', action: 'offsiteUpdate', template: 'OFFSITE_UPDATE' }),
      FUP({ followup_id: 'fu_aaaaaaaaaaaaaaa3', action: 'updateRequestRelay', template: 'UPDATE_REQUEST', status: 'shadow' }),
      // Repair timeline §16: arrival items (pending, i.e. the user switched them from Shadow to Approval).
      FUP({ followup_id: 'fu_aaaaaaaaaaaaaaa5', action: 'arrivalOffsiteUpdate', template: 'OFFSITE_UPDATE',
        facts: { unit: 'B13014', dealerName: 'Example Truck Center', stageLabel: 'Repair', arrivedAt: new Date(2026, 10, 27, 14, 5).getTime() } }),
      FUP({ followup_id: 'fu_aaaaaaaaaaaaaaa6', action: 'arrivalDealerNote', template: 'STATUS_CHECK',
        asks: [{ key: 'CURRENT_STATUS', text: 'CONFIRM CHECK-IN' }, { key: 'DIAGNOSIS', text: 'DIAGNOSIS ETA' }] }),
      // FEAT-3 item 6: an overdue tow (breach) opens the Relay comment on the TOW WR, not the primary WR.
      FUP({ followup_id: 'fu_aaaaaaaaaaaaaaa7', action: 'towCheck', template: 'TOW_CHECK', escalate: true, escalate_reason: 'tow_overdue',
        asks: [{ key: 'CURRENT_STATUS', text: 'PLEASE CONFIRM TOW ETA / PICKUP STATUS' }],
        facts: { unit: 'B13014', towWrId: 'tow-wr-0001', towFrom: 'ABE40', towTo: 'MIMY01', towDirection: 'yard-to-yard', towCreatedAt: new Date(2026, 10, 27, 14, 5).getTime(), towHours: 25 },
        ref: { refMode: 'relay', wrId: 'tow-wr-0001', vendorSync: 'vendor_system', vendor: 'FLEETNET' } }),
    ];
    const kase = { case_id: 'ap_0123456789abcdef', unit_id: 'B13014', state: 'MONITORING', reasons: [],
      recommendation: { actionsRequiringApproval: [{ action: 'Ask the dealer for an update', actionClass: 'vendor_follow_up' }] } };
    const unitItem = { unit_id: 'UK600', coverage: 'not_down', followUps: [FUP({ unit_id: 'UK600', case_id: null, followup_id: 'fu_aaaaaaaaaaaaaaa4', action: 'proposalText', template: 'UPDATE_REQUEST',
      asks: [{ key: 'ETR', text: 'ETR' }], facts: { unit: 'UK600', dtnaCaseNo: '1234567', ro: '55' } })], followUpGate: { gate: 'NO_REPLY_REF', watch: null } };
    const api = {
      status: vi.fn(async () => ({ ok: true, enabled: true, runState: 'running', supervisorEnabled: true, config: { features: {}, scope: {},
        followUp: { enabled: true, maxAsks: 3, linksBlock: true, repeatRequestLine: true, actions: { updateRequest: { mode: 'approval' } } } },
        followUp: { enabled: true, downEvaluated: 28, pendingNoCase: 3 }, ai: {}, resources: {} })),
      coverage: vi.fn(async () => ({ ok: false })),
      units: vi.fn(async () => ({ ok: true, total: 1, items: [unitItem] })),
      cases: vi.fn(async () => ({ ok: true, total: 1, items: [Object.assign({ followUpPending: 'updateRequest' }, kase)] })),
      getCase: vi.fn(async () => ({ ok: true, case: kase, runs: [], findings: [], conflicts: {}, events: [], eventsTotal: 0, steps: [], proposals: [], record: null, memory: {},
        followUps, followUpGate: { gate: 'COMMITMENT_PENDING', watch: { reason: 'COMMITMENT_PENDING', revisitAt: new Date(2026, 11, 3, 20).getTime() } } })),
      setConfig: vi.fn(async () => ({ ok: true })), control: vi.fn(async () => ({ ok: true })),
      review: vi.fn(async () => ({ ok: true, status: 'dismissed' })), harnessRun: vi.fn(async () => ({ ok: true })), onChanged: vi.fn(() => () => {}),
    };
    const openDecisivReplyModal = vi.fn(async () => {});
    const openCommentModal = vi.fn(async () => {});
    const toast = { show: vi.fn() };
    const modal = { show() {}, close() {} };
    const h = view.init(mount, { bus, addTab: vi.fn(), api, document, window: {}, state: { get: () => ({ fleet: { rows: [ROW] } }) }, toast, modal,
      openDecisivReplyModal, openCommentModal });
    bus.emit('ui:view-change', { to: 'autopilot' });
    await flush();
    const texts = () => walk(h.root).map((n) => n.textContent);
    expect(texts()).toContain('Follow-up: 28 down units evaluated · 3 pending without a case');
    expect(texts()).toContain('Follow-up modes: updateRequest approval');
    walk(h.root).find((n) => n.getAttribute && n.getAttribute('data-case') === 'ap_0123456789abcdef').click();
    await flush();
    const nodes = walk(h.root);
    expect(texts()).toContain('Vendor follow-up (requires approval — not executed by Autopilot)');
    expect(texts()).toContain('⏳ Waiting: dealer said they would update Thu 12/03');
    expect(texts()).toContain('Ask the dealer for an update (superseded by Vendor follow-up: the dealer said they would update by a set time)');
    const pre = nodes.find((n) => n.tagName === 'PRE');
    expect(pre.textContent.split('\n')[0]).toBe('STATUS CHECK - EXAMPLE TRUCK CENTER - B13014');
    expect(pre.textContent).toContain(' 1. CONFIRM REPAIR STILL ON TRACK FOR 12/10 ETR');
    const box = (id) => nodes.find((n) => n.getAttribute && n.getAttribute('data-followup') === id);
    // Part C: the card's action buttons (.ap-act); the ⋯ Details toggle and source links are not actions.
    const btns = (b) => walk(b).filter((n) => n.tagName === 'BUTTON' && /\bap-act\b/.test(n.className)).map((n) => n.textContent);
    expect(btns(box('fu_aaaaaaaaaaaaaaa1'))).toEqual(['Open Decisiv reply', 'Dismiss']);
    expect(btns(box('fu_aaaaaaaaaaaaaaa2'))).toEqual(['Open Relay comment', 'Dismiss']);
    expect(btns(box('fu_aaaaaaaaaaaaaaa3'))).toEqual([]);
    expect(walk(box('fu_aaaaaaaaaaaaaaa3')).some((n) => n.textContent === 'Shadow — would stage')).toBe(true);
    walk(box('fu_aaaaaaaaaaaaaaa1')).find((n) => n.textContent === 'Open Decisiv reply').click();
    await flush();
    expect(openDecisivReplyModal).toHaveBeenCalledTimes(1);
    const [row, ref, od, opts] = openDecisivReplyModal.mock.calls[0];
    expect(row).toBe(ROW);
    expect(ref).toBe(null);
    expect(od).toEqual({ modal, toast });
    expect(opts.followUp).toMatchObject({ template: 'STATUS_CHECK', asks: followUps[0].asks, maxAsks: 3, linksBlock: true, repeatRequestLine: true });
    expect(opts.caseIdHint).toBe('1000002');   // FEAT-5 item 8b: the item's case number goes to the roster read as a hint
    walk(box('fu_aaaaaaaaaaaaaaa2')).find((n) => n.textContent === 'Open Relay comment').click();
    await flush();
    expect(openCommentModal).toHaveBeenCalledWith(ROW, WRID, { modal, toast }, { initialTemplate: 'offsite-update', autoDraft: true, followUp: { followupId: 'fu_aaaaaaaaaaaaaaa2' } });
    walk(box('fu_aaaaaaaaaaaaaaa1')).find((n) => n.textContent === 'Dismiss').click();
    await flush();
    expect(api.review).toHaveBeenCalledWith('ap_0123456789abcdef', 'dismiss-followup:updateRequest', undefined);
    // Arrival items: the Relay one opens the Offsite Update comment with arrivedAt, the dealer one the Decisiv reply titled UNIT ARRIVED.
    expect(btns(box('fu_aaaaaaaaaaaaaaa5'))).toEqual(['Open Relay comment', 'Dismiss']);
    expect(btns(box('fu_aaaaaaaaaaaaaaa6'))).toEqual(['Open Decisiv reply', 'Dismiss']);
    expect(walk(box('fu_aaaaaaaaaaaaaaa6')).find((n) => n.tagName === 'PRE').textContent.split('\n')[0]).toBe('UNIT ARRIVED - EXAMPLE TRUCK CENTER - B13014');
    walk(box('fu_aaaaaaaaaaaaaaa5')).find((n) => n.textContent === 'Open Relay comment').click();
    await flush();
    expect(openCommentModal).toHaveBeenLastCalledWith(ROW, WRID, { modal, toast },
      { initialTemplate: 'offsite-update', autoDraft: true, followUp: { followupId: 'fu_aaaaaaaaaaaaaaa5', arrivedAt: new Date(2026, 10, 27, 14, 5).getTime() } });
    walk(box('fu_aaaaaaaaaaaaaaa6')).find((n) => n.textContent === 'Open Decisiv reply').click();
    await flush();
    expect(openDecisivReplyModal.mock.calls[1][3].followUp).toMatchObject({ template: 'STATUS_CHECK', arrival: true, maxAsks: 3 });
    walk(box('fu_aaaaaaaaaaaaaaa6')).find((n) => n.textContent === 'Dismiss').click();
    await flush();
    expect(api.review).toHaveBeenLastCalledWith('ap_0123456789abcdef', 'dismiss-followup:arrivalDealerNote', undefined);
    expect(btns(box('fu_aaaaaaaaaaaaaaa7'))).toEqual(['Open Relay comment', 'Dismiss']);
    walk(box('fu_aaaaaaaaaaaaaaa7')).find((n) => n.textContent === 'Open Relay comment').click();
    await flush();
    const towCall = openCommentModal.mock.calls[openCommentModal.mock.calls.length - 1];
    expect(towCall.slice(0, 3)).toEqual([ROW, 'tow-wr-0001', { modal, toast }]);
    expect(towCall[3].initialText.split('\n').slice(0, 2)).toEqual(['TOW CHECK - B13014',
      'TOW B13014 ABE40 \u2192 MIMY01 (YARD-TO-YARD): WR CREATED 11/27 2:05 PM, 25 H AGO, NO PICKUP/COMPLETION SEEN']);

    // Units: the filter checkbox sends followUp: true; the Follow-up button opens the same block with a unit: target.
    const label = walk(h.root).find((n) => n.tagName === 'LABEL' && (n.children || []).some((c) => c.textContent === 'Vendor follow-up pending'));
    const cb = label.children[0];
    cb.checked = true;
    cb.dispatch('change');
    await flush();
    expect(api.units).toHaveBeenLastCalledWith(expect.objectContaining({ followUp: true }));
    walk(h.root).find((n) => n.tagName === 'BUTTON' && n.textContent === 'Follow-up').click();
    await flush();
    const panel = walk(h.root);
    expect(panel.some((n) => n.textContent === 'Unit UK600')).toBe(true);
    const pbox = panel.find((n) => n.getAttribute && n.getAttribute('data-followup') === 'fu_aaaaaaaaaaaaaaa4');
    expect(walk(pbox).some((n) => n.textContent === L.FOLLOW_UP_PROPOSAL_LABEL)).toBe(true);
    expect(walk(pbox).find((n) => n.tagName === 'PRE').textContent).toContain('REF: DTNA CASE 1234567 \u00B7 RO 55');
    expect(btns(pbox)).toEqual(['Dismiss']);
    walk(pbox).find((n) => n.textContent === 'Dismiss').click();
    await flush();
    expect(api.review).toHaveBeenLastCalledWith('unit:UK600', 'dismiss-followup:proposalText', undefined);
    expect(walk(h.root).every((n) => !n.innerHTML)).toBe(true);
    view._resetForTests();
  });

  it('Part C pure helpers: whySentence, dmPreviewText, settingsPatch, businessHoursPatch, actionModeRows, saveErrorText, sourceLinks', () => {
    expect(L.whySentence('template rule 7', { staleHours: 36 })).toBe('No dealer update in 36 h and no ETR on file.');
    expect(L.whySentence('template rule 5', { farEtrCheckInDays: 3 })).toBe('No dealer check-in for 3 business days while the ETR is still far off.');
    expect(L.whySentence('ETR 2026-11-26 passed')).toBe('The ETR 11/26 passed.');
    expect(L.whySentence('canonical reply_to_vendor')).toBe('The dealer is waiting on a reply from us.');
    expect(L.whySentence('DTNA case not pulled')).toBe('DTNA case not pulled.');
    const dm = L.dmPreviewText({ unit_id: 'B1', note_at: new Date(2026, 10, 28, 9, 5).getTime(),
      facts: { unit: 'B1', dealerName: 'Example Dealer', stageLabel: 'IN REPAIR', etr: '2026-12-03', partsStatus: 'ordered', downtimeDays: 4, refUrl: 'https://x.decisiv.net/fleet/estimates/1' } });
    expect(dm.split('\n')).toEqual(['❓ *B1* · Example Dealer asked (11/28 09:05): "‹question from the dealer thread›"',
      'CONTEXT: IN REPAIR · ETR 12/03 · PARTS ordered · DOWN 4 DAYS', 'Decisiv ↗', '_Nothing was sent to the dealer._']);
    const meta = { ranges: { staleHours: { min: 1, max: 168 } }, intervalMs: { min: 60000, max: 3600000 } };
    expect(L.settingsPatch('staleHours', ' 48 ', meta)).toEqual({ ok: true, patch: { followUp: { staleHours: 48 } } });
    for (const v of ['0', '169', '1.5', '', '-3']) expect(L.settingsPatch('staleHours', v, meta).ok, v).toBe(false);
    expect(L.settingsPatch('intervalMin', '60', meta)).toEqual({ ok: true, patch: { intervalMs: 3600000 } });
    expect(L.settingsPatch('nope', '1', meta).ok).toBe(false);
    const bh = { enabled: true, start: 7, end: 18, days: [1, 2, 3, 4, 5] };
    expect(L.businessHoursPatch(bh, { end: 7 }).ok).toBe(false);
    expect(L.businessHoursPatch(bh, { days: [] }).ok).toBe(false);
    expect(L.businessHoursPatch(bh, { days: [6, 0, 6] })).toEqual({ ok: true, patch: { followUp: { businessHours: { enabled: true, start: 7, end: 18, days: [0, 6] } } } });
    const rows = L.actionModeRows({ config: { followUp: { actions: { updateRequest: { mode: 'approval' }, dealerQuestion: { mode: 'auto' } } } },
      followUpMeta: { actions: ['updateRequest', 'dealerQuestion'], autoLocked: ['updateRequest'] } });
    expect(rows.map((r) => [r.action, r.mode, r.segments.map((s) => s.label).join('|')])).toEqual([
      ['updateRequest', 'approval', 'Off|Shadow|Approve|Auto 🔒'], ['dealerQuestion', 'auto', 'Off|Shadow|Approve|Auto']]);
    expect(rows[0].segments[3]).toMatchObject({ locked: true, title: 'Auto-send not enabled yet' });
    expect(L.saveErrorText({ ok: false, code: 'LOCKED_V2', field: 'followUp.actions.updateRequest.mode' })).toBe('Auto-send not enabled yet');
    expect(L.saveErrorText({ ok: false, code: 'INVALID_INPUT', field: 'followUp.staleHours' })).toBe('The value is not valid. (followUp.staleHours)');
    expect(L.sourceLinks({ refUrl: 'javascript:alert(1)', dtnaCaseNo: '123' }, {}, { serviceUrl: 'http://x', workRequestId: 'wr-1' }))
      .toEqual([{ label: 'Relay WR wr-1', url: '' }, { label: 'DTNA case 123', url: '' }]);
  });

  it('the view source never assigns innerHTML', () => {
    const src = fs.readFileSync(path.join(ROOT, 'renderer', 'src', 'js', 'views', 'autopilot.js'), 'utf8');
    expect(src).not.toMatch(/\.innerHTML\s*=/);
    expect(src).not.toMatch(/insertAdjacentHTML|outerHTML/);
  });
});
