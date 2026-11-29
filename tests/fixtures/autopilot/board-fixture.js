// tests/fixtures/autopilot/board-fixture.js — synthetic Part C board data (no real units, dealers or people).
// Shared by tests/autopilot-view-redesign-dom.test.js and the screenshot harness
// tests/smoke/autopilot-view-render.html. ESM, no test-framework imports.
const H = 3600000;
const DAY = 24 * H;
const ymd = (ms) => { const d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

export const DTNA_CASE = '500gx000002E4U5AAK';
const DEC = (n) => 'https://volvopg.asist.decisiv.net/fleet/estimates/' + n;

export function fleetRows() {
  return [
    { equipmentId: '322283', workRequestId: 'wr-322283', serviceUrl: 'https://aap.example.com/services/322283', asistSrUrl: DEC('900201') },
    { equipmentId: 'B13014', workRequestId: 'wr-b13014', serviceUrl: 'https://aap.example.com/services/B13014', asistSrUrl: DEC('900202') },
    { equipmentId: 'B12263', workRequestId: 'wr-b12263', offsiteShopEventUrl: 'https://dtna.my.site.com/Servicetracker/s/case/' + DTNA_CASE + '/detail' },
    { equipmentId: '321185', workRequestId: 'wr-321185', serviceUrl: 'https://aap.example.com/services/321185' },
    { equipmentId: '330145', workRequestId: 'wr-330145' },
    { equipmentId: '341002', workRequestId: 'wr-341002', asistSrUrl: DEC('900206') },
    { equipmentId: 'UK600', workRequestId: 'wr-uk600' },
  ];
}

export function statusFixture(now, o) {
  const x = o || {};
  return {
    ok: true, enabled: true, runState: x.runState || 'running', supervisorEnabled: true, supervisorEnvOverride: null,
    worker: { name: 'autopilot', state: 'idle', nextRunAt: now + 4 * 60000 },
    lastTick: { at: now - 60000, ms: 812, cpuMs: 140, outcome: 'ok' },
    config: {
      enabled: true, runState: 'running', intervalMs: 300000, oosDays: 3, maxCasesPerTick: 3, dailyCap: 1000,
      features: { oosInvestigation: true, longDwellInvestigation: true, evidenceCollection: true, aiInvestigation: true, localHistory: true, liveReads: true },
      ai: { dailyCap: 1000 }, queue: { maxConcurrent: 2 },
      scope: { mode: 'fleet', domicile: 'ABE40', units: [], filter: { domiciles: [], carriers: [], scacs: [], vendors: [], units: [] } },
      followUp: {
        enabled: true, shadow: x.shadow === true, scope: 'offsite', staleHours: 24, farEtrCheckInDays: 2, escalateNoUpdateDays: 3, ourAskCooldownHours: 48,
        maxAsks: 3, commitmentGraceHours: 3, linksBlock: true, repeatRequestLine: true,
        businessHours: { enabled: false, start: 7, end: 18, days: [1, 2, 3, 4, 5] },
        actions: {
          offsiteUpdate: { mode: 'approval' }, updateRequest: { mode: 'approval' }, updateRequestRelay: { mode: 'off' }, dealerQuestion: { mode: 'auto' },
          completeFlag: { mode: 'approval' }, proposalText: { mode: 'approval' }, dtnaUpdateRequest: { mode: 'approval' },
        },
      },
    },
    followUpMeta: {
      actions: ['offsiteUpdate', 'updateRequest', 'updateRequestRelay', 'dealerQuestion', 'completeFlag', 'proposalText', 'dtnaUpdateRequest'],
      autoLocked: ['offsiteUpdate', 'updateRequest', 'updateRequestRelay', 'completeFlag', 'proposalText', 'dtnaUpdateRequest'],
      ranges: {
        staleHours: { min: 1, max: 168 }, farEtrCheckInDays: { min: 1, max: 10 }, commitmentGraceHours: { min: 0, max: 24 },
        escalateNoUpdateDays: { min: 1, max: 14 }, ourAskCooldownHours: { min: 4, max: 168 }, maxAsks: { min: 1, max: 5 },
      },
      intervalMs: { min: 60000, max: 3600000 },
    },
    followUp: { enabled: true, downEvaluated: 14, pendingNoCase: 4, justMeChannel: { id: 'D0123ABCD', name: 'just-me', at: now - 3 * H }, aiToday: 4, aiDailyMax: 60 },
    counts: { open: 6, etaOverdue: 2, needsReview: 1, auth: 0, byState: { MONITORING: 4, NEEDS_REVIEW: 1, RECOMMENDATION_READY: 1 }, byDomicile: { ABE40: 6 } },
    auth: { midway: 'HEALTHY' }, ai: { today: 12, cap: 1000, outcomes: { ok: 10 }, lanes: { gateway: 12 }, p50: 2100, p95: 5200 },
    resources: { rssMb: 410, heapUsedMb: 180 }, jobs: null, scope: { unitsNotInFleet: [], fleetDown: 42 },
  };
}

function fu(o) {
  return Object.assign({
    case_id: null, status: 'pending', asks: [], confirmAsks: [], repeat: null, repeat_n: null, last_asked_at: null, commitment: null, escalate: false,
    escalate_reason: null, judge_decision: null, judge_reason: null, gate: null, note_at: null, closed_at: null, close_reason: null,
  }, o);
}

export function boardFixture(now) {
  const t = now;
  const items = [
    fu({
      followup_id: 'fu_000000000000a001', unit_id: '322283', case_id: 'ap_0123456789abcdef', action: 'dealerQuestion', template: 'JUSTME_QUESTION', status: 'pending',
      staged_at: t - 3 * H, updated_at: t - 2 * H, note_at: t - 3 * H - 600000, why: ['canonical reply_to_vendor'], gate: 'WE_OWE_REPLY', fingerprint: 'fq1',
      facts: { unit: '322283', dealerName: 'Example Freightliner', dealerCity: 'Allentown', dealerState: 'PA', component: 'Aftertreatment', stageLabel: 'AWAITING APPROVAL',
        etr: ymd(t + 3 * DAY), partsStatus: null, downtimeDays: 12, refUrl: DEC('900201') },
      ref: { refMode: 'dealer', refUrl: DEC('900201'), caseNo: '4102231' },
    }),
    fu({
      followup_id: 'fu_000000000000a002', unit_id: 'B13014', action: 'updateRequest', template: 'UPDATE_REQUEST_REVISED', staged_at: t - 50 * 60000, updated_at: t - 50 * 60000,
      repeat_n: 2, last_asked_at: t - 2 * DAY, repeat: { n: 2, lastAskedAt: t - 2 * DAY }, fingerprint: 'fu2',
      asks: [{ key: 'REVISED_ETR', text: 'REVISED ETR' }, { key: 'DELAY_REASON', text: 'REASON FOR THE DELAY' }],
      why: ['template rule 3', 'ETR ' + ymd(t - 2 * DAY) + ' passed', 'last dealer update 11/25'], judge_decision: 'send', judge_reason: 'ETR passed and the dealer has not posted since',
      facts: { unit: 'B13014', dealerName: 'Example Truck Center', dealerCity: 'Bethlehem', dealerState: 'PA', component: 'Engine', stage: 'repair', stageLabel: 'IN REPAIR',
        stageAsOf: t - 3 * DAY, etr: ymd(t - 2 * DAY), etrMissed: true, caseNo: '4102232', ro: '55120', downtimeDays: 9, refUrl: DEC('900202') },
      ref: { refMode: 'dealer', refUrl: DEC('900202'), caseNo: '4102232', ro: '55120' },
    }),
    fu({
      followup_id: 'fu_000000000000a003', unit_id: 'B12263', action: 'dtnaUpdateRequest', template: 'STATUS_CHECK', staged_at: t - 2 * H, updated_at: t - 2 * H, fingerprint: 'fu3',
      asks: [{ key: 'CURRENT_STATUS', text: 'CURRENT REPAIR STATUS' }, { key: 'ETR', text: 'ETR' }], why: ['template rule 5'],
      facts: { unit: 'B12263', dealerName: 'Example Western Star', dealerCity: 'Reading', dealerState: 'PA', component: 'Transmission', stageLabel: 'IN DIAGNOSIS',
        stageAsOf: t - 4 * DAY, etr: ymd(t + 9 * DAY), dtnaCaseNo: '15739936', downtimeDays: 6 },
      ref: { refMode: 'dtna', dtnaCaseId: DTNA_CASE, dtnaCaseNo: '15739936' },
    }),
    fu({
      followup_id: 'fu_000000000000a004', unit_id: '321185', action: 'completeFlag', template: 'COMPLETE_FLAG', staged_at: t - 5 * H, updated_at: t - 5 * H, fingerprint: 'fu4',
      why: ['repair complete'],
      facts: { unit: '321185', dealerName: 'Example Kenworth', dealerCity: 'Easton', dealerState: 'PA', component: 'Brakes', stage: 'ready', stageLabel: 'READY', readyAt: ymd(t - DAY),
        readySource: 'dealer', downtimeDays: 15 },
      ref: { refMode: 'dealer' },
    }),
    fu({
      followup_id: 'fu_000000000000a005', unit_id: '330145', action: 'offsiteUpdate', template: 'OFFSITE_UPDATE', staged_at: t - 30 * 60000, updated_at: t - 30 * 60000, fingerprint: 'fu5',
      why: ['new off-site stage', 'new off-site etr'],
      facts: { unit: '330145', dealerName: 'Example International', dealerCity: 'Hazleton', dealerState: 'PA', component: 'Cooling', stageLabel: 'IN REPAIR', stageAsOf: t - 6 * H,
        etr: ymd(t + 2 * DAY), partsStatus: 'ordered', partsEta: ymd(t + DAY), downtimeDays: 4 },
      ref: { refMode: 'dealer' },
    }),
    fu({
      followup_id: 'fu_000000000000a006', unit_id: '341002', action: 'updateRequest', template: 'PARTS_UPDATE_REQUEST', status: 'shadow', staged_at: t - 4 * H, updated_at: t - 4 * H,
      fingerprint: 'fu6', asks: [{ key: 'PARTS_ETA', text: 'PARTS ETA' }, { key: 'ORDER_NUMBER', text: 'PARTS ORDER NUMBER' }], why: ['template rule 7'],
      facts: { unit: '341002', dealerName: 'Example Mack', dealerCity: 'Scranton', dealerState: 'PA', component: 'Turbo', stageLabel: 'IN REPAIR', partsStatus: 'backorder',
        partsAsOf: t - 2 * DAY, downtimeDays: 21, refUrl: DEC('900206') },
      ref: { refMode: 'dealer', refUrl: DEC('900206') },
    }),
    fu({
      followup_id: 'fu_000000000000a007', unit_id: 'UK600', action: 'proposalText', template: 'UPDATE_REQUEST', staged_at: t - 6 * H, updated_at: t - 6 * H, fingerprint: 'fu7',
      asks: [{ key: 'CURRENT_STATUS', text: 'CURRENT REPAIR STATUS' }, { key: 'ETR', text: 'ETR' }], why: ['template rule 7', 'DTNA case not pulled'],
      facts: { unit: 'UK600', dealerName: 'Example Volvo Trucks', dealerCity: 'Wilkes-Barre', dealerState: 'PA', component: 'Electrical', stageLabel: 'CHECKED IN', dtnaCaseNo: '1234567',
        ro: '55', downtimeDays: 3 },
      ref: { refMode: 'proposal', dtnaCaseNo: '1234567', ro: '55' },
    }),
  ];
  const S = (o) => Object.assign({ stage: null, stageLabel: null, etr: null, etrMissed: false, partsStatus: null, partsEta: null, partsDelay: false, dealerCity: null,
    dealerState: 'PA', lastDealerUpdateAt: t - 6 * H, refMode: 'dealer', refUrl: null, dtnaCaseNo: null, dtnaCaseId: null }, o);
  const gates = [
    { unit: '322283', decision: 'stage', gate: 'WE_OWE_REPLY', at: t - 60000, caseId: 'ap_0123456789abcdef', watch: null,
      summary: S({ stage: 'approval', stageLabel: 'AWAITING APPROVAL', etr: ymd(t + 3 * DAY), dealerName: 'Example Freightliner', dealerCity: 'Allentown', component: 'Aftertreatment', downtimeDays: 12, refUrl: DEC('900201') }) },
    { unit: '387220', decision: 'stage', gate: 'WE_OWE_DECISION', at: t - 60000, caseId: null, watch: null,
      summary: S({ stage: 'diagnosis', stageLabel: 'IN DIAGNOSIS', dealerName: 'Example Peterbilt', dealerCity: 'Lancaster', component: 'Suspension', downtimeDays: 5, lastDealerUpdateAt: t - 2 * H }) },
    { unit: 'B13014', decision: 'stage', gate: null, at: t - 60000, caseId: null, watch: null,
      summary: S({ stage: 'repair', stageLabel: 'IN REPAIR', etr: ymd(t - 2 * DAY), etrMissed: true, dealerName: 'Example Truck Center', dealerCity: 'Bethlehem', component: 'Engine', downtimeDays: 9, lastDealerUpdateAt: t - 3 * DAY }) },
    { unit: 'B12263', decision: 'stage', gate: null, at: t - 60000, caseId: null, watch: null,
      summary: S({ stage: 'diagnosis', stageLabel: 'IN DIAGNOSIS', etr: ymd(t + 9 * DAY), dealerName: 'Example Western Star', dealerCity: 'Reading', component: 'Transmission', downtimeDays: 6, refMode: 'dtna', dtnaCaseNo: '15739936', dtnaCaseId: DTNA_CASE, lastDealerUpdateAt: t - 4 * DAY }) },
    { unit: '321185', decision: 'flag', gate: 'REPAIR_COMPLETE', at: t - 60000, caseId: 'ap_00000000000000c4', watch: null,
      summary: S({ stage: 'ready', stageLabel: 'READY', dealerName: 'Example Kenworth', dealerCity: 'Easton', component: 'Brakes', downtimeDays: 15 }) },
    { unit: '330145', decision: 'watch', gate: 'COMMITMENT_PENDING', at: t - 60000, caseId: null, watch: { reason: 'COMMITMENT_PENDING', revisitAt: t + 2 * DAY },
      summary: S({ stage: 'repair', stageLabel: 'IN REPAIR', etr: ymd(t + 2 * DAY), partsStatus: 'ordered', partsEta: ymd(t + DAY), dealerName: 'Example International', dealerCity: 'Hazleton', component: 'Cooling', downtimeDays: 4 }) },
    { unit: '341002', decision: 'stage', gate: null, at: t - 60000, caseId: 'ap_00000000000000c6', watch: null,
      summary: S({ stage: 'repair', stageLabel: 'IN REPAIR', partsStatus: 'backorder', dealerName: 'Example Mack', dealerCity: 'Scranton', component: 'Turbo', downtimeDays: 21, lastDealerUpdateAt: t - 2 * DAY }) },
    { unit: 'UK600', decision: 'proposal', gate: 'NO_REPLY_REF', at: t - 60000, caseId: null, watch: null,
      summary: S({ stage: 'arrival', stageLabel: 'CHECKED IN', dealerName: 'Example Volvo Trucks', dealerCity: 'Wilkes-Barre', component: 'Electrical', downtimeDays: 3, refMode: 'proposal', dtnaCaseNo: '1234567' }) },
    { unit: '355610', decision: 'watch', gate: 'FAR_ETR_QUIET', at: t - 60000, caseId: null, watch: { reason: 'FAR_ETR_QUIET', revisitAt: t + DAY },
      summary: S({ stage: 'repair', stageLabel: 'IN REPAIR', etr: ymd(t + 12 * DAY), dealerName: 'Example Freightliner', dealerCity: 'Allentown', component: 'Body / cab', downtimeDays: 18, lastDealerUpdateAt: t - 20 * H }) },
    { unit: '362004', decision: 'watch', gate: 'DEALER_FRESH', at: t - 60000, caseId: null, watch: { reason: 'DEALER_FRESH', revisitAt: t + 14 * H },
      summary: S({ stage: 'approval', stageLabel: 'AWAITING APPROVAL', etr: ymd(t + 5 * DAY), dealerName: 'Example Truck Center', dealerCity: 'Bethlehem', component: 'Clutch', downtimeDays: 7, lastDealerUpdateAt: t - 10 * H }) },
    { unit: '370118', decision: 'none', gate: 'NO_EPISODE_EVIDENCE', at: t - 60000, caseId: null, watch: null, summary: null },
    { unit: '399001', decision: 'none', gate: 'NOT_OFFSITE', at: t - 60000, caseId: null, watch: null, summary: null },
  ];
  const recent = [
    fu({ followup_id: 'fu_000000000000b001', unit_id: '362004', action: 'updateRequest', template: 'UPDATE_REQUEST', status: 'sent_seen', staged_at: t - 9 * H, closed_at: t - 7 * H,
      close_reason: 'our_note', facts: { unit: '362004', dealerName: 'Example Truck Center', component: 'Clutch' } }),
    fu({ followup_id: 'fu_000000000000b002', unit_id: '322283', action: 'dealerQuestion', template: 'JUSTME_QUESTION', status: 'sent_dm', staged_at: t - 30 * H, closed_at: t - 29 * H,
      close_reason: 'justme', facts: { unit: '322283', dealerName: 'Example Freightliner', component: 'Aftertreatment' } }),
    fu({ followup_id: 'fu_000000000000b003', unit_id: '355610', action: 'updateRequest', template: 'STATUS_CHECK', status: 'dismissed', staged_at: t - 30 * H, closed_at: t - 26 * H,
      close_reason: 'Called the shop; ETR confirmed', facts: { unit: '355610', dealerName: 'Example Freightliner', component: 'Body / cab' } }),
    fu({ followup_id: 'fu_000000000000b004', unit_id: '330145', action: 'updateRequest', template: 'UPDATE_REQUEST', status: 'superseded', staged_at: t - 28 * H, closed_at: t - 20 * H,
      close_reason: 'offsite_update', facts: { unit: '330145', dealerName: 'Example International', component: 'Cooling' } }),
    fu({ followup_id: 'fu_000000000000b005', unit_id: '341002', action: 'updateRequest', template: 'PARTS_UPDATE_REQUEST', status: 'skipped', staged_at: t - 50 * H, closed_at: t - 49 * H,
      close_reason: 'ai_skip', judge_reason: 'Dealer posted a parts ETA in the thread an hour ago', facts: { unit: '341002', dealerName: 'Example Mack', component: 'Turbo' } }),
    fu({ followup_id: 'fu_000000000000b006', unit_id: 'B13014', action: 'updateRequest', template: 'UPDATE_REQUEST', status: 'expired', staged_at: t - 5 * DAY, closed_at: t - 2 * DAY,
      close_reason: 'pending_expiry', facts: { unit: 'B13014', dealerName: 'Example Truck Center', component: 'Engine' } }),
  ];
  return { ok: true, enabled: true, items, recent, gates, sentToday: 1 };
}

export function casesFixture() {
  return {
    ok: true, total: 2, items: [
      { case_id: 'ap_0123456789abcdef', unit_id: '322283', domicile: 'ABE40', state: 'NEEDS_REVIEW', primary_reason: 'WAITING_ESTIMATE_APPROVAL', days_down: 12, priority: 71, followUpPending: 'dealerQuestion' },
      { case_id: 'ap_00000000000000c6', unit_id: '341002', domicile: 'ABE40', state: 'MONITORING', primary_reason: 'WAITING_PARTS', days_down: 21, priority: 64 },
    ],
  };
}

export function caseFixture(now) {
  const kase = { case_id: 'ap_0123456789abcdef', unit_id: '322283', domicile: 'ABE40', state: 'NEEDS_REVIEW', days_down: 12, repair_phase: 'approval', reasons: [{ code: 'WAITING_ESTIMATE_APPROVAL' }],
    review_status: 'open', ai_findings: { summary: 'The estimate is waiting on our approval; the dealer asked whether to proceed.' } };
  const b = boardFixture(now);
  return { ok: true, case: kase, runs: [], findings: [], conflicts: {}, events: [{ at: now - DAY, kind: 'transition', to_state: 'NEEDS_REVIEW', reason_code: 'new' }], eventsTotal: 1,
    steps: [], proposals: [], record: null, memory: {}, followUps: [b.items[0]], followUpGate: b.gates[0] };
}
