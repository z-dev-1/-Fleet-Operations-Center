// tests/dev-data-validation.test.js — TEMPORARY: the DEV-ONLY, READ-ONLY data-validation probe
// (src/dev/dev-data-validation.js). Fakes only, no network. REMOVE with the probe. Proves:
//  - enum / money / escalation normalisation, freshness lag + stale, the open-WR and live-primary rules,
//  - the pendingSignal twin matches the renderer rule on a pending and a non-pending case,
//  - a warm-AAP run with a cold Decisiv window: approval pending -> approved, changed:true, offsite.warm:false,
//  - a cold-AAP run: aapState NOT_WARM, every unit NOT_WARM, no AAP read,
//  - no forbidden (write / window-opening) method is ever called; the only file written is outPath,
//  - start() is inert without FLEET_DEV_AP_LIVECHECK=1; app.js gates the require on it.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = require('../src/dev/dev-data-validation');
const apConfigMod = require('../src/autopilot/config');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const H = 3600e3;
const EST_URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/12345678';

function forbidden(calls, names) {
  const o = {};
  for (const n of names) o[n] = () => { calls.push(n); throw new Error('forbidden call ' + n); };
  return o;
}
function fixture({ aapWarm = true } = {}) {
  const calls = [];
  const reads = [];
  const created = new Date(NOW - 3 * 24 * H).toISOString();
  const cachedRow = {
    equipmentId: 'U1', lifecycleState: 'Unavailable', workRequestId: 'W1', serviceState: 'Estimate Pending Approval', subState: '',
    estimatePendingCost: 1500, estimateStatus: 'approved', created, vendor: 'X', escalations: '',
    offsiteShopEventUrl: EST_URL, savedOffsiteUrl: EST_URL, asistSrUrl: EST_URL, asistSource: 'estimate', _offsiteWrId: 'W1',
    _secondaryWRs: [],
  };
  const upRow = { equipmentId: 'U2', lifecycleState: 'Available', workRequestId: 'W9' };
  const item = {
    id: 'W1', workRequestId: 'W1', assetDisplayName: 'U1', lifecycleState: 'UNAVAILABLE', vendor: 'X', escalations: [],
    status: { description: { value: 'ESTIMATE_APPROVED', displayText: 'Estimate Approved' } }, subStatus: '',
    modifiedTimestamp: NOW - 2 * H, scheduledDateTime: Date.parse(created), totalEstimatePendingApprovalCost: 0,
  };
  const detail = { workRequest: { state: 'OPEN', modifiedDateTime: NOW - 2 * H, comments: [
    { timestamp: NOW - 2 * H, text: 'Estimate approved ' + EST_URL, createdBy: 'jdoe', internalOnly: true },
  ] } };
  const aap = Object.assign(forbidden(calls, ['getService', 'apiPost', 'apiPut', 'apiGet', 'refreshUnit', 'findOpenWO', 'buildFleetDataset',
    'createWorkOrder', 'updateEscalations', 'evaluateInPage', 'dispose']), {
    isWarm: () => aapWarm,
    searchServices: async (b) => { reads.push('searchServices'); return { serviceAggregates: b.category === 'PLANNED' ? [] : [item] }; },
    getServiceIfWarm: async (id) => { reads.push('getServiceIfWarm:' + id); return id === 'W1' ? detail : null; },
    getServiceHistoryCached: async () => { reads.push('history'); return []; },
  });
  const decisiv = Object.assign(forbidden(calls, ['getCaseStatusSummary', 'getCaseStatus', 'getActivityLogs', 'getCasePage', 'getEstimateDetail',
    'apiGet', 'apiGetForCase', 'apiPostForCase', 'withWindow', 'dispose']), {
    isWarm: () => false,
    originFor: () => 'https://volvopg.asist.decisiv.net',
    getCaseStatusSummaryIfWarm: async () => { reads.push('decisivSummary'); return { ok: false, code: 'DECISIV_NOT_WARM' }; },
    getActivityLogsIfWarm: async () => { reads.push('decisivLogs'); throw Object.assign(new Error('cold'), { code: 'DECISIV_NOT_WARM' }); },
    formatActivityLogs: () => ({ text: '' }),
  });
  const docs = { fleetData: { rows: [cachedRow, upRow], syncedAt: new Date(NOW - 30 * 60e3).toISOString() }, decisivCaseCache: {}, dtnaCaseCache: {}, canonicalState: { units: {} } };
  const store = Object.assign(forbidden(calls, ['save', 'update', 'updateAsync', 'delete', 'setWriteHook']), {
    load: (k, f) => (k in docs ? JSON.parse(JSON.stringify(docs[k])) : f),
  });
  const rtStore = Object.assign(forbidden(calls, ['ready', 'putUnitState', 'setLocationState', 'setNotewatchState', 'upsertEpisode', 'upsertEvent', 'setMeta', 'bumpRev']), {
    tableExists: () => true,
    getUnitState: () => ({ unitId: 'U1', rev: 3, builtAt: NOW - 5 * H, status: { stage: 'approval', lastWo: 'Estimate Pending Approval|', towPending: false }, notewatch: null }),
    episodesOf: () => [],
    eventsOfEpisode: () => [],
  });
  const cs = Object.assign(forbidden(calls, ['upsertFollowUp', 'closeFollowUps', 'closeFollowUpsNotIn', 'closeAllOpenFollowUps', 'upsertLedger',
    'upsertCommitment', 'metaSet', 'transition', 'persistRun', 'dismissFollowUp']), {
    ledgerFor: () => [], commitmentsFor: () => [], listOpen: () => [], listFollowUps: () => [], openCasesWithVendorFollowUp: () => new Set(),
  });
  const apIndex = Object.assign(forbidden(calls, ['boot', 'runOnce', 'control', 'setConfig', 'review', 'followUpPassOnce', 'recordWriteLedger']), {
    followUpBoard: () => ({ ok: true, enabled: true, gates: [{ unit: 'U1', decision: 'none', gate: 'WE_OWE_APPROVAL', at: NOW - H }] }),
  });
  const dtnaClient = forbidden(calls, ['pullCase', 'bulkPull', 'syncAttachments', 'listCaseIds', 'getComment', 'getCaseRecord', 'getComments']);
  const deps = {
    aap, decisiv, store, rtStore, cs, apIndex, dtnaClient,
    apConfig: { loadAutopilotConfig: () => apConfigMod.resolveAutopilotConfig({}, {}) },
    perfFlags: { loadExtract: () => ({ enabled: false }) },
    dtnaSession: Object.assign(forbidden(calls, ['openLoginWindow', 'backgroundLogin', 'ensureContext']), { canAutoSync: () => false }),
    dtnaCapture: { current: () => null, ageMs: () => Infinity },
    dtnaConstants: { CONTEXT_MAX_AGE_MS: 30 * 60e3 },
    paths: { P: {} }, electronApp: null,
  };
  return { deps, calls, reads };
}
const tmpOut = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dv-')), 'validation-raw.json');

describe('normalisation helpers', () => {
  it('status: displayText or enum compare', () => {
    expect(P.norm('Estimate Pending Approval')).toBe('ESTIMATE_PENDING_APPROVAL');
    expect(P.statusMatch('Estimate Pending Approval', { value: 'ESTIMATE_PENDING_APPROVAL', displayText: '' })).toBe(true);
    expect(P.statusMatch('Estimate Pending Approval', { value: 'ESTIMATE_APPROVED', displayText: 'Estimate Approved' })).toBe(false);
  });
  it('money and escalation sets', () => {
    expect(P.moneyEq('$1,500.00', 1500)).toBe(true);
    expect(P.moneyEq('', 0)).toBe(true);
    expect(P.moneyEq(1, 1.02)).toBe(false);
    expect(P.escSet('mcs high value; Late ETA')).toEqual(['LATE_ETA', 'MCS_HIGH_VALUE']);
    expect(P.escSet(['Late ETA', 'MCS High Value'])).toEqual(['LATE_ETA', 'MCS_HIGH_VALUE']);
  });
  it('freshness lag and stale', () => {
    const a = P.freshRow('wr.lastComment', '2026-12-01T10:00:00Z', '2026-12-01T15:12:00Z');
    expect(a.lagHours).toBe(5.2);
    expect(a.stale).toBe(true);
    expect(P.freshRow('x', '2026-12-01T10:00:00Z', '2026-12-01T10:10:00Z').stale).toBe(false);
    const m = P.freshRow('x', null, '2026-12-01T10:10:00Z');
    expect(m.stale).toBe(null);
    expect(m.note).toBe('cached missing');
  });
  it('cached open WRs and the live primary rule', () => {
    const wrs = P.cachedOpenWrs({ workRequestId: 'A', serviceState: 'In Progress',
      _secondaryWRs: [{ workRequestId: 'B', serviceState: 'Completed' }, { workRequestId: 'C', serviceState: 'Open', _wrType: 'planned' }] });
    expect(wrs.map((w) => [w.wrId, w.kind, w.open])).toEqual([['A', 'primary', true], ['B', 'secondary', false], ['C', 'planned', true]]);
    const st = (v) => ({ description: { value: v } });
    const un = { id: 'U', status: st('IN_PROGRESS'), modifiedTimestamp: 10 };
    const pl = { id: 'PL', status: st('IN_PROGRESS'), modifiedTimestamp: 20 };
    const done = { id: 'D', status: st('COMPLETED'), modifiedTimestamp: 30 };
    expect(P.livePrimary([un, done], [un, pl, done]).id).toBe('U');
    expect(P.livePrimary([done], [pl, done]).id).toBe('PL');
  });
  it('pendingSignal twin pins the renderer rule', () => {
    expect(P.pendingSignal({ serviceState: 'Estimate Pending Approval' }, { primary: true })).toEqual({ pending: true, source: 'aap' });
    expect(P.pendingSignal({ estimateStatus: 'submitted', estimatePendingCost: '$10' }, { primary: true })).toEqual({ pending: true, source: 'both' });
    expect(P.pendingSignal({ serviceState: 'In Progress', estimatePendingCost: '' }, { primary: true })).toEqual({ pending: false, source: null });
  });
  it('redacts emails and phone numbers', () => {
    expect(P._redact('call 555-123-4567 or a.b@x.com')).toBe('call [phone] or [email]');
  });
});

describe('run() with fakes', () => {
  it('warm AAP, cold Decisiv: approval pending -> approved, changed, offsite NOT_WARM, no forbidden call', async () => {
    const { deps, calls, reads } = fixture();
    const outPath = tmpOut();
    const r = await P.run({ deps, outPath, now: () => NOW, unitGapMs: 0 });
    expect(r.outPath).toBe(outPath);
    const doc = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    expect(doc.probeComplete).toBe(true);
    expect(doc.aapState).toBe('WARM');
    expect(doc.decisivState).toEqual({ volvo: 'NOT_WARM', pssmfleet: 'NOT_WARM', paccarpg: 'NOT_WARM' });
    expect(doc.unitCount).toBe(1);
    expect(doc.fleet.downCount).toBe(1);
    const u = doc.units[0];
    expect(u.unit).toBe('U1');
    expect(u.state).toBe('OK');
    expect(u.errors).toEqual([]);
    expect(u.autopilotInputs.cachedDecision.recomputedError).toBeUndefined();
    expect(u.autopilotInputs.liveDecisionError).toBeUndefined();
    expect(u.wrIds.primaryLive).toBe('W1');
    const acc = (f) => u.accuracy.find((a) => a.field === f);
    expect(acc('wr.status').match).toBe(false);
    expect(acc('estimate.pendingCost').match).toBe(false);
    expect(acc('wr.openSet').match).toBe(true);
    expect(acc('offsite.ref').match).toBe(true);
    expect(acc('offsite.approval').cached).toEqual({ state: 'pending', source: 'pendingCost' });
    expect(acc('offsite.approval').live).toEqual({ state: 'approved', source: 'rowStatus' });
    const fr = u.freshness.find((f) => f.field === 'wr.modified');
    expect(fr.stale).toBe(false);
    const ap = u.autopilotInputs;
    expect(ap.cachedDecision.recomputed.approval.state).toBe('pending');
    expect(ap.liveDecision.approval.state).toBe('approved');
    expect(ap.changed).toBe(true);
    expect(ap.reasons.some((s) => s.startsWith('approval: cached pending (pendingCost) → live approved'))).toBe(true);
    expect(u.offsite.warm).toBe(false);
    expect(u.offsite.state).toBe('NOT_WARM');
    expect(reads).not.toContain('decisivSummary');
    expect(reads).not.toContain('decisivLogs');
    expect(calls).toEqual([]);
    expect(fs.readdirSync(path.dirname(outPath))).toEqual(['validation-raw.json']);
  });

  it('cold AAP: every unit NOT_WARM and no AAP read', async () => {
    const { deps, calls, reads } = fixture({ aapWarm: false });
    const outPath = tmpOut();
    await P.run({ deps, outPath, now: () => NOW, unitGapMs: 0 });
    const doc = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    expect(doc.probeComplete).toBe(true);
    expect(doc.aapState).toBe('NOT_WARM');
    expect(doc.units.length).toBe(1);
    expect(doc.units.every((u) => u.state === 'NOT_WARM')).toBe(true);
    expect(reads).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('warm DTNA: getCaseRecord and getComments are called with silent:true', async () => {
    const { deps, calls } = fixture();
    const seen = [];
    deps.dtnaSession.canAutoSync = () => true;
    deps.dtnaCapture = { current: () => ({ ok: true }), ageMs: () => 60e3 };
    deps.dtnaClient = Object.assign(forbidden(calls, ['pullCase', 'bulkPull', 'syncAttachments', 'listCaseIds', 'getComment']), {
      getCaseRecord: async (id, opts) => { seen.push(['getCaseRecord', id, opts]); return { ok: true, value: { Id: id } }; },
      getComments: async (id, opts) => { seen.push(['getComments', id, opts]); return { ok: true, value: [] }; },
      normalizeCase: (rec, ro, com, o) => ({ caseId: o.caseId, caseNumber: '' }),
    });
    const r = await P.liveDtna({ kind: 'dtna', caseId: 'C1' }, { caseNumber: 'N1' }, deps, NOW);
    expect(r.state).toBe('WARM');
    expect(r.errors).toEqual([]);
    expect(r.entry).toEqual({ caseId: 'C1', caseNumber: 'N1' });
    expect(seen).toEqual([['getCaseRecord', 'C1', { silent: true }], ['getComments', 'C1', { silent: true }]]);
    expect(calls).toEqual([]);
  });

  it('a hung read is cut by the read timeout and recorded inline', async () => {
    const { deps } = fixture();
    deps.aap.getServiceIfWarm = () => new Promise(() => {});
    const t = await P.withTimeout(deps.aap.getServiceIfWarm('W1'), 20, 'getServiceIfWarm').catch((e) => e);
    expect(t.code).toBe('PROBE_READ_TIMEOUT');
  });
});

describe('gating', () => {
  const prev = process.env.FLEET_DEV_AP_LIVECHECK;
  afterEach(() => { if (prev === undefined) delete process.env.FLEET_DEV_AP_LIVECHECK; else process.env.FLEET_DEV_AP_LIVECHECK = prev; });
  it('start() is inert without FLEET_DEV_AP_LIVECHECK=1', () => {
    delete process.env.FLEET_DEV_AP_LIVECHECK;
    expect(P.start({ log: console })).toBe(false);
  });
  it('app.js requires the probe only inside the env gate', () => {
    const APP_SRC = fs.readFileSync(path.join(ROOT, 'src/app.js'), 'utf8');
    const gate = APP_SRC.indexOf("if (process.env.FLEET_DEV_AP_LIVECHECK === '1')");
    const req = APP_SRC.indexOf("require('./dev/dev-data-validation')");
    expect(gate).toBeGreaterThan(0);
    expect(req).toBeGreaterThan(gate);
    expect(APP_SRC.split("require('./dev/dev-data-validation')").length).toBe(2);
  });
});
