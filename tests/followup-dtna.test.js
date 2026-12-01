// tests/followup-dtna.test.js — Autopilot phase 2 Part B: DTNA-only off-site units get the
// same dealer follow-up templates as Decisiv units, staged as dtnaUpdateRequest and sent only
// by the user through the existing "Post to DTNA" modal (dtna:post-comment -> write gate).
// Covers: gates, dealer vs our-own DTNA comments, the ledger (thread rows and the write-gate
// import of dtnaComment / dtnaChatter), the DTNA REF line, the Auto lock, a B12263-shaped pass,
// the judge list and dismiss. The autopilot never calls a DTNA write. Synthetic data only.
process.env.TZ = 'America/New_York';
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
vi.setConfig({ testTimeout: 30000 });
const OF = require('../src/autopilot/offsite-followup');
const OT = require('../src/autopilot/offsite-truth');
const L = require('../src/autopilot/fu-ledger');
const CM = require('../src/autopilot/fu-commitments');
const C = require('../src/autopilot/config');
const RAD = require('../src/writes/relay-action-draft');
const WX = require('../src/repair-intel/wo-extract');
const F = require('./helpers/autopilot-fakes.cjs');
const A = require('../src/scrapers/followup_assist');

const MIN = 60000;
const H = 60 * MIN;
const DAY = 24 * H;
const at = (d, h = 10, m = 0) => new Date(2026, 10, d, h, m).getTime();
const iso = (ms) => new Date(ms).toISOString();
const NOW = at(28, 12);   // Sat 11/28/2026 12:00 local
const CASE = '500gx000002E4U5AAK';
const DTNA_URL = 'https://dtna.my.site.com/Servicetracker/s/case/' + CASE + '/detail';
const ASK_TEXT = 'UPDATE REQUEST - EXAMPLE FREIGHTLINER - B12263 - ENGINE\nLAST STATUS: IN REPAIR AS OF 11/22\nNEED:\n 1. CURRENT REPAIR STATUS\n 2. ETR\n'
  + 'REASON: UNIT DOWN \u00B7 DOWNTIME: 6 DAYS\nREF: DTNA CASE 15739936';
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();   // src/dtna/thread.js stripHtml collapses the posted text
const silent = { debug() {}, info() {}, warn() {} };

// B12263 shape: Freightliner, unavailable, owned DTNA case URL, DTNA case number, stage repair, created 9 days ago, no Relay facts.
function mkRow(extra) {
  return Object.assign({
    equipmentId: 'B12263', assetType: 'tractor', workRequestId: 'wr-9', created: iso(NOW - 9 * DAY), lifecycleState: 'Unavailable',
    lifecycleReason: 'Offsite Shop Repair', dealerName: 'Example Freightliner', make: 'Freightliner', savedPrimaryComponent: 'Engine',
    offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '15739936', offsiteStage: 'repair', offsiteStageSince: iso(at(22, 9)),
    offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] },
  }, extra || {});
}
const comment = (id, t, from, text) => ({ id, type: 'Comment', at: iso(t), from, text });
function mkEntry(extra) {
  return Object.assign({
    caseId: CASE, caseNumber: '15739936', repairOrderId: 'a1Bxx0000001AAA', repairOrderNo: '7781', offsiteStage: 'repair',
    stageSince: iso(at(22, 9)), pulledAt: iso(NOW - H),
    comments: [comment('c1', at(24, 14), 'Pat Advisor', 'Waiting on parts, tech assigned')],
  }, extra || {});
}
const ev = (row, o) => OF.evaluate(Object.assign({ row, canonicalUnit: {}, decisivCase: null, dtnaCase: mkEntry(), ledger: [], commitments: [],
  partsEtas: [], caseReasons: [], aiVendorFollowUp: false, now: NOW, cfg: {} }, o || {}));
const dealer = (e) => e.items.find((i) => i.action === 'dtnaUpdateRequest' || i.action === 'proposalText' || i.action === 'updateRequest'
  || i.action === 'updateRequestRelay');
const render = (spec, refMode) => RAD.renderUpdateRequest(spec.facts, {}, {
  followUp: { templateId: spec.template, asks: spec.asks, confirmAsks: spec.confirmAsks, repeat: spec.repeat, commitment: spec.commitment, escalate: spec.escalate, refMode },
}).text;

describe('dtnaRefOf', () => {
  it('owned DTNA case URL -> { caseId, caseNumber }; WR mismatch, other hosts and bad numbers -> null / no number', () => {
    expect(OF.dtnaRefOf(mkRow())).toEqual({ caseId: CASE, caseNumber: '15739936' });
    expect(OF.dtnaRefOf(mkRow({ _offsiteWrId: 'wr-1' }))).toBe(null);
    expect(OF.dtnaRefOf(mkRow({ offsiteShopEventUrl: 'https://evil.example/' + DTNA_URL }))).toBe(null);
    expect(OF.dtnaRefOf(mkRow({ dtnaCaseNumber: 'abc' }))).toEqual({ caseId: CASE, caseNumber: null });
    expect(OF.dtnaRefOf(mkRow({ dtnaCaseNumber: '' }))).toEqual({ caseId: CASE, caseNumber: null });
  });
});

describe('gates for a DTNA unit', () => {
  it('owned case + pulled entry with a repair order -> one dtnaUpdateRequest, gate null, REF DTNA CASE, no escalation', () => {
    const e = ev(mkRow({ dealerCallAttempts: 2 }));
    expect(e).toMatchObject({ decision: 'stage', gate: null, gateDetail: null, episodeKey: 'wr-9:none' });
    const s = dealer(e);
    expect(s).toMatchObject({ action: 'dtnaUpdateRequest', template: 'UPDATE_REQUEST', escalate: false, escalateReason: null });
    expect(s.ref).toMatchObject({ refMode: 'dtna', dtnaCaseId: CASE, dtnaCaseNo: '15739936' });
    const text = render(s, 'dtna');
    expect(text.split('\n').pop()).toBe('REF: DTNA CASE 15739936 \u00B7 RO 7781');
    expect(text).not.toMatch(/http|dtna\.my\.site\.com|amazon|relay/i);
  });

  it('no entry, another case id, no repair order, or mode off -> updateRequestRelay on the WR (same text) plus one why line', () => {
    const base = ev(mkRow(), { dtnaCase: null });
    expect(base).toMatchObject({ decision: 'stage', gate: 'NO_REPLY_REF', gateDetail: 'dtna' });
    const p0 = dealer(base);
    expect(p0.action).toBe('updateRequestRelay');
    expect(p0.ref).toMatchObject({ refMode: 'relay', wrId: 'wr-9', vendorSync: 'rg_only' });
    const cases = [
      [{ dtnaCase: null }, 'DTNA case not pulled'],
      [{ dtnaCase: mkEntry({ caseId: '500gx000009Z9Z9ZZZ' }) }, 'DTNA case not pulled'],
      [{ dtnaCase: mkEntry({ repairOrderId: '' }) }, 'DTNA case has no repair order'],
      [{ cfg: { followUp: { actions: { dtnaUpdateRequest: { mode: 'off' } } } } }, 'DTNA action off'],
    ];
    for (const [o, why] of cases) {
      const e = ev(mkRow(), o);
      expect(e, why).toMatchObject({ decision: 'stage', gate: 'NO_REPLY_REF', gateDetail: 'dtna' });
      const p = dealer(e);
      expect(p.action).toBe('updateRequestRelay');
      expect(p.why).toContain(why);
      expect(p.why.filter((w) => /^DTNA /.test(w))).toEqual([why]);
      expect(render(p, 'relay')).toBe(render(p0, 'relay'));
      expect(p.facts).toEqual(p0.facts);
      expect(p.ref.dtnaCaseId).toBe(undefined);
    }
    // No Relay Garage work order: the old proposalText path, with the same DTNA why line.
    const np = dealer(ev(mkRow({ workRequestId: '' }), { dtnaCase: null }));
    expect(np.action).toBe('proposalText');
    expect(np.why).toEqual(expect.arrayContaining(['DTNA case not pulled', 'no Relay Garage work order']));
    expect(render(np, 'proposal').split('\n').pop()).toBe('REF: DTNA CASE 15739936');
  });

  it('a Decisiv reply ref always wins over a DTNA entry', () => {
    const e = ev(mkRow({ asistSrUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/900100' }));
    expect(dealer(e).action).toBe('updateRequest');
  });

  it('a dealer DTNA comment < 24 h old -> watch DEALER_FRESH', () => {
    const e = ev(mkRow(), { dtnaCase: mkEntry({ comments: [comment('c2', NOW - 2 * H, 'Pat Advisor', 'Still working on it')] }) });
    expect(e).toMatchObject({ decision: 'watch', gate: 'DEALER_FRESH' });
    expect(e.items.some((i) => i.action === 'dtnaUpdateRequest')).toBe(false);
  });

  it('an AFP FAS ask < 48 h old (one-line thread text) -> OUR_NOTE_COOLDOWN', () => {
    const e = ev(mkRow(), { dtnaCase: mkEntry({ comments: [comment('c1', at(24, 14), 'Pat Advisor', 'Waiting on parts'),
      comment('c9', NOW - 10 * H, 'AFP FAS', oneLine(ASK_TEXT))] }) });
    expect(e.gate).toBe('OUR_NOTE_COOLDOWN');
  });

  it('a dealer ETR after our DTNA ask answers it (ANSWERED)', () => {
    const row = mkRow();
    const entry = mkEntry({ comments: [comment('c9', at(25, 9), 'AFP FAS', oneLine(ASK_TEXT))] });
    const episode = { startMs: OF.episodeOf(row).startMs };
    const last = L.lastMessages({ row, ledger: [], now: NOW, episode, dtnaCase: entry, episodeKey: 'wr-9:none' });
    expect(last.askedAt.ETR).toBe(at(25, 9));
    const resolver = { lastOffsiteAt: at(26, 10), fields: { etr: { offsite: { value: '2026-12-01', at: at(26, 10) } } } };
    expect(L.dedupeAsks({ keys: ['ETR'], template: 'UPDATE_REQUEST', ledger: [], last, resolver, now: NOW, cfg: {}, episodeKey: 'wr-9:none' }).gate).toBe('ANSWERED');
  });

  it('"will update Thursday" on DTNA -> COMMITMENT_PENDING, then FOLLOW_UP after the due time', () => {
    const entry = mkEntry({ comments: [comment('c3', at(24, 10), 'Pat Advisor', 'Tech is on it, will update Thursday')] });
    const row = mkRow({ offsiteStageSince: iso(at(24, 10)) });
    const episode = { startMs: OF.episodeOf(row).startMs };
    const msgs = L.dtnaMessages(entry, { now: NOW, episode }).filter((m) => m.side === 'dealer')
      .map((m) => ({ at: m.at, side: m.side, source: 'dtna', text: m.text }));
    const pc = CM.parseCommitments(msgs, { unit: 'B12263' });
    expect(pc.commitments).toHaveLength(1);
    const commitments = pc.commitments.map((c) => ({ at: c.at, due_at: c.dueAt, side: c.side, source: c.source, kind: c.kind }));
    const before = ev(row, { dtnaCase: entry, commitments, now: at(26, 12) });
    expect(before).toMatchObject({ decision: 'watch', gate: 'COMMITMENT_PENDING' });
    const after = ev(row, { dtnaCase: entry, commitments });
    expect(dealer(after)).toMatchObject({ action: 'dtnaUpdateRequest', template: 'FOLLOW_UP' });
  });

  it('a DTNA ready stage (row has no stage) -> completeFlag and no dealer item', () => {
    const e = ev(mkRow({ offsiteStage: '', offsiteStageSince: '' }), { dtnaCase: mkEntry({ offsiteStage: 'ready', stageSince: iso(at(27, 9)) }) });
    expect(e).toMatchObject({ decision: 'flag', gate: 'REPAIR_COMPLETE' });
    expect(e.items.map((i) => i.action)).toContain('completeFlag');
    expect(e.items.some((i) => i.action === 'dtnaUpdateRequest')).toBe(false);
  });

  it('a pending estimate -> WE_OWE_APPROVAL', () => {
    expect(ev(mkRow({ estimatePendingCost: '$900.00' })).gate).toBe('WE_OWE_APPROVAL');
  });

  it('CONFIRMATION NEEDED reads "DTNA SHOWS", never DECISIV', () => {
    const relay = { kind: 'etcMention', marker: 'met', etcKind: 'repairCompletion', at: iso(at(22, 10)), source: 'relaygarage/fas', side: 'amazon', via: 'comment' };
    const e = ev(mkRow({ relayFacts: { facts: [relay], events: [] } }));
    const s = dealer(e);
    expect(s.action).toBe('dtnaUpdateRequest');
    expect(s.confirmAsks.length).toBeGreaterThan(0);
    for (const c of s.confirmAsks) expect(c.text).toMatch(/^DTNA SHOWS /);
    expect(render(s, 'dtna')).not.toMatch(/DECISIV/);
    // Decisiv default stays.
    const r = OT.resolveOffsiteTruth({ row: mkRow({ relayFacts: { facts: [relay], events: [] } }), now: NOW, episode: { startMs: NOW - 9 * DAY } });
    expect(r.confirmAsks[0].text).toMatch(/^DECISIV SHOWS /);
  });

  it('a stale DTNA pull still stages, with a "DTNA data pulled" why line', () => {
    const s = dealer(ev(mkRow(), { dtnaCase: mkEntry({ pulledAt: iso(at(25, 8)) }) }));
    expect(s.action).toBe('dtnaUpdateRequest');
    expect(s.why).toContain('DTNA data pulled 11/25');
  });
});

describe('DTNA sides, thread ledger rows and fingerprints', () => {
  it('dtnaSideOf matches parseDtnaFeedLines sides', () => {
    const names = ['AFP FAS', 'AFP FAS Team', 'API User', 'ROSync API', 'Geofence Bot', 'CRM Admin', 'Pat Advisor', 'Example Freightliner Service'];
    const thread = names.map((n) => 'Nov 24, 2026 at 2:05 PM \u2014 ' + n + ': hello').join('\n');
    const sides = WX.parseDtnaFeedLines(thread).map((x) => x.side);
    expect(names.map(L.dtnaSideOf)).toEqual(sides);
    expect(sides).toEqual(['amazon', 'amazon', 'system', 'system', 'system', 'oem', 'dealer', 'dealer']);
  });

  it('threadLedgerRows emits channel dtna ask rows for AFP FAS comments only; the one-line text parses to the posted asks', () => {
    const entry = mkEntry({ comments: [comment('c1', at(24, 14), 'Pat Advisor', 'Waiting on parts'), comment('c9', at(25, 9), 'AFP FAS', oneLine(ASK_TEXT)),
      comment('', at(25, 10), 'API User', 'RO synced'), comment('c0', at(1, 9), 'AFP FAS', 'old episode')] });
    const rows = L.threadLedgerRows(mkRow(), { unit: 'B12263', episodeKey: 'wr-9:none', episode: { startMs: NOW - 9 * DAY }, now: NOW, dtnaCase: entry });
    const d = rows.filter((r) => r.channel === 'dtna');
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ what: 'asks', source: 'thread', status: 'sent', source_ref: 'dtna:B12263:c9', at: at(25, 9), episode_key: 'wr-9:none' });
    expect(JSON.parse(d[0].keys_json)).toEqual(L.parseOurText(ASK_TEXT).asks);
    expect(L.parseOurText(oneLine(ASK_TEXT)).asks).toEqual(['CURRENT_STATUS', 'ETR']);
  });

  it('our earlier DTNA ask past the cooldown -> 2ND REQUEST line and a new fingerprint (cycleAt)', () => {
    const first = dealer(ev(mkRow()));
    const entry = mkEntry({ comments: [comment('c1', at(22, 10), 'Pat Advisor', 'Waiting on parts'), comment('c9', at(24, 9), 'AFP FAS', oneLine(ASK_TEXT))] });
    const second = dealer(ev(mkRow(), { dtnaCase: entry }));
    expect(second.action).toBe('dtnaUpdateRequest');
    expect(second.repeat).toEqual({ n: 2, lastAskedAt: at(24, 9) });
    expect(render(second, 'dtna')).toContain('2ND REQUEST - LAST ASKED 11/24');
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect(L.itemFp({ action: 'dtnaUpdateRequest', template: 'UPDATE_REQUEST', asks: [] }, { episodeKey: 'k', cycleAt: 1 }))
      .not.toBe(L.itemFp({ action: 'dtnaUpdateRequest', template: 'UPDATE_REQUEST', asks: [] }, { episodeKey: 'k', cycleAt: 2 }));
  });

  it('a sent write-gate row that also shows up as a DTNA thread comment counts once', () => {
    const keys = L.parseOurText(ASK_TEXT).asks;
    const ledger = [{ channel: 'dtna', what: 'asks', fp: L.asksFp(keys), keys_json: JSON.stringify(keys), status: 'sent', source: 'write_gate', source_ref: 'w1', at: at(25, 8, 58), episode_key: 'wr-9:none' }];
    const entry = mkEntry({ comments: [comment('c9', at(25, 9), 'AFP FAS', oneLine(ASK_TEXT))] });
    const last = L.lastMessages({ row: mkRow(), ledger, now: NOW, episode: { startMs: NOW - 9 * DAY }, dtnaCase: entry, episodeKey: 'wr-9:none' });
    expect(last.openAsk.n).toBe(1);
    const noThread = L.lastMessages({ row: mkRow(), ledger, now: NOW, episode: { startMs: NOW - 9 * DAY }, dtnaCase: mkEntry({ comments: [] }), episodeKey: 'wr-9:none' });
    expect(noThread.openAsk).toMatchObject({ n: 1, at: at(25, 8, 58) });
  });
});

describe('REF line (refMode dtna)', () => {
  const facts = { unit: 'B12263', dealerName: 'Example Freightliner', dtnaCaseNo: '15739936', ro: '7781', caseNo: '21500001',
    refUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/900100', stageLabel: 'IN REPAIR', downtimeDays: 9 };
  const asks = [{ key: 'ETR', text: 'ETR' }];
  it('the DTNA case number and RO only; never a URL; no case number -> no case id', () => {
    const t = RAD.renderUpdateRequest(facts, {}, { followUp: { templateId: 'UPDATE_REQUEST', asks, refMode: 'dtna' } }).text;
    expect(t.split('\n').pop()).toBe('REF: DTNA CASE 15739936 \u00B7 RO 7781');
    expect(t).not.toMatch(/http|decisiv|dtna\.my\.site\.com/i);
    const t2 = RAD.renderUpdateRequest(Object.assign({}, facts, { dtnaCaseNo: null }), {}, { followUp: { templateId: 'UPDATE_REQUEST', asks, refMode: 'dtna' } }).text;
    expect(t2.split('\n').pop()).toBe('REF: RO 7781');
    const t3 = RAD.renderUpdateRequest(Object.assign({}, facts, { dtnaCaseNo: null, ro: null }), {}, { followUp: { templateId: 'UPDATE_REQUEST', asks, refMode: 'dtna' } }).text;
    expect(t3).not.toMatch(/REF:/);
  });
});

describe('config: dtnaUpdateRequest modes and the Auto lock', () => {
  it('defaults to approval; is in FU_ACTIONS and AUTO_LOCKED', () => {
    expect(C.FU_ACTIONS).toContain('dtnaUpdateRequest');
    expect(C.AUTO_LOCKED).toContain('dtnaUpdateRequest');
    expect(C.resolveAutopilotConfig({ autopilot: {} }, {}).followUp.actions.dtnaUpdateRequest).toEqual({ mode: 'approval' });
  });
  it('a stored auto -> approval + warning; off / shadow / approval kept', () => {
    const r = C.resolveAutopilotConfig({ autopilot: { followUp: { actions: { dtnaUpdateRequest: { mode: 'auto' } } } } }, {});
    expect(r.followUp.actions.dtnaUpdateRequest.mode).toBe('approval');
    expect(r.warnings).toContain('followup-auto-locked:dtnaUpdateRequest');
    for (const m of ['off', 'shadow', 'approval']) {
      expect(C.resolveAutopilotConfig({ autopilot: { followUp: { actions: { dtnaUpdateRequest: { mode: m } } } } }, {}).followUp.actions.dtnaUpdateRequest.mode).toBe(m);
    }
  });
  it('setConfig auto -> LOCKED_V2 with the field; nothing written', () => {
    F.freshDb('fudtnacfg');
    const env = F.mkEnv();
    const before = JSON.stringify(env.settings.doc);
    expect(env.ap.setConfig({ followUp: { actions: { dtnaUpdateRequest: { mode: 'auto' } } } }))
      .toEqual({ ok: false, code: 'LOCKED_V2', field: 'followUp.actions.dtnaUpdateRequest.mode' });
    expect(JSON.stringify(env.settings.doc)).toBe(before);
  });
});

// ── pass level ──────────────────────────────────────────────────────────
const READ_PORTS = new Set(['readStore', 'generation', 'fleetFreshness', 'canonical', 'isDown', 'riEvents', 'riAnalysis', 'riRepeat',
  'vendorScorecards', 'downCause', 'offsiteUrlOf', 'dtnaCasesForUnit', 'dtnaStatus', 'aperiaCachedIssues', 'aperiaStatus', 'aapIsWarm',
  'decisivIsWarm', 'authState', 'aiQueue', 'aiStatus', 'isolatedLaneAvailable']);
function setup(o) {
  const x = o || {};
  F.freshDb('fudtna');
  const clock = F.clock(NOW);
  const entry = x.entry === undefined ? mkEntry() : x.entry;
  const world = F.mkWorld({ rows: x.rows || [mkRow()], lastOkAt: NOW - H });
  world.docs = Object.assign({}, world.docs, { dtnaCaseCache: entry ? { version: 1, cases: { [CASE]: entry } } : null });
  const used = [];
  const real = F.fakePorts(world);
  const ports = new Proxy(real, { get(t, k) { if (typeof k === 'string') used.push(k); return t[k]; } });
  const autopilot = { followUp: Object.assign({ actions: { offsiteUpdate: { mode: 'off' } } }, x.followUp || {}) };
  const env = F.mkEnv({ clock, world, ports, autopilot });
  F.schema.ensureSchema();
  env.used = used;
  env.pass = () => env.ctl.followUpPassOnce({ now: env.clock.now() });
  env.fus = () => F.cs.listFollowUps({ unitId: 'B12263', limit: 50 });
  return env;
}

describe('B12263-shaped pass', () => {
  it('stages one dtnaUpdateRequest / UPDATE_REQUEST ending in REF: DTNA CASE 15739936; only read ports are used', () => {
    const env = setup({ entry: mkEntry({ repairOrderNo: '' }) });
    const r = env.pass();
    expect(r.ok).toBe(true);
    const rows = env.fus().filter((x) => x.action === 'dtnaUpdateRequest');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'pending', template: 'UPDATE_REQUEST', episode_key: 'wr-9:none' });
    expect(rows[0].ref).toMatchObject({ refMode: 'dtna', dtnaCaseId: CASE });
    expect(render(rows[0], 'dtna').split('\n').pop()).toBe('REF: DTNA CASE 15739936');
    expect(env.fus().some((x) => x.action === 'proposalText')).toBe(false);
    expect(env.ctl.followUpGateFor('B12263')).toMatchObject({ decision: 'stage', gate: null });
    expect(env.used.length).toBeGreaterThan(0);
    for (const k of env.used) expect(READ_PORTS.has(k), k).toBe(true);
    expect(Object.keys(require.cache).some((p) => /[\\/]src[\\/]dtna[\\/]writes\.js$/.test(p))).toBe(false);
  });

  // updateRequestRelay defaults to 'off'; the user's settings run it in 'approval' (report.md, defect 1).
  const RELAY_ON = { actions: { offsiteUpdate: { mode: 'off' }, updateRequestRelay: { mode: 'approval' } } };
  it('no cache entry -> one updateRequestRelay row on the WR (relay mode approval)', () => {
    const env = setup({ entry: null, followUp: RELAY_ON });
    env.pass();
    expect(env.fus().map((x) => x.action)).toEqual(['updateRequestRelay']);
    expect(env.fus()[0].ref).toMatchObject({ refMode: 'relay', wrId: 'wr-9' });
  });

  it('no cache entry, relay at its default off -> nothing staged', () => {
    const env = setup({ entry: null });
    env.pass();
    expect(env.fus().map((x) => x.action)).toEqual([]);
  });

  it('mode off applies on the next pass: the DTNA row closes and the Relay WR request is staged', () => {
    const env = setup({ followUp: RELAY_ON });
    env.pass();
    expect(env.fus().find((x) => x.action === 'dtnaUpdateRequest').status).toBe('pending');
    expect(env.ap.setConfig({ followUp: { actions: { dtnaUpdateRequest: { mode: 'off' } } } }).ok).toBe(true);
    env.clock.advance(MIN);
    env.pass();
    const open = env.fus().filter((x) => ['pending', 'shadow', 'watching'].includes(x.status));
    expect(open.map((x) => x.action)).toEqual(['updateRequestRelay']);
  });

  it('mode shadow stages a shadow row; the global shadow switch does too', () => {
    const env = setup({ followUp: { actions: { offsiteUpdate: { mode: 'off' }, dtnaUpdateRequest: { mode: 'shadow' } } } });
    env.pass();
    expect(env.fus().find((x) => x.action === 'dtnaUpdateRequest').status).toBe('shadow');
    const env2 = setup({ followUp: { shadow: true } });
    env2.pass();
    expect(env2.fus().find((x) => x.action === 'dtnaUpdateRequest').status).toBe('shadow');
  });

  it('listJudgeable returns the dtnaUpdateRequest row; dismiss writes a dtna ledger row', () => {
    const env = setup();
    env.pass();
    expect(F.cs.listJudgeable({ limit: 10 }).map((x) => x.action)).toContain('dtnaUpdateRequest');
    const r = env.ap.review('unit:B12263', 'dismiss-followup:dtnaUpdateRequest');
    expect(r).toMatchObject({ ok: true, status: 'dismissed' });
    const l = F.cs.ledgerFor('B12263', 'wr-9:none').filter((x) => x.source === 'autopilot');
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ channel: 'dtna', status: 'dismissed', what: 'asks' });
  });

  it('unitRow returns the owned DTNA entry; the judge prompt labels DTNA messages', () => {
    const env = setup();
    const u = env.ap.unitRow('B12263');
    expect(u.ok).toBe(true);
    expect(u.dtnaCase.caseId).toBe(CASE);
    const p = A._judgePrompt({ template: 'UPDATE_REQUEST', asks: [], facts: {} }, u.row, { now: NOW, dtnaCase: u.dtnaCase });
    expect(p).toMatch(/- DEALER 11\/24 14:00 DTNA: "Waiting on parts, tech assigned"/);
  });
});

describe('write-gate import of dtnaComment / dtnaChatter', () => {
  const item = (o) => Object.assign({ id: 'd1', kind: 'dtnaComment', unit: 'B12263', createdAt: iso(at(27, 9)), state: 'pending',
    payload: { caseId: CASE, repairOrderId: 'a1Bxx0000001AAA', repairOrderNo: '7781', text: ASK_TEXT } }, o);
  const ledger = () => F.cs.ledgerFor('B12263', 'wr-9:none').filter((r) => r.source === 'write_gate');
  const imp = (env, items) => A._importWriteGate(env.ap, items, { logger: silent });

  it('pending dtnaComment and sent dtnaChatter -> channel dtna ask rows on the wr:none episode; no text stored', () => {
    const env = setup();
    const r = imp(env, [item(), item({ id: 'd2', kind: 'dtnaChatter', state: 'sent', payload: { caseId: CASE, repairOrderNo: '7781', text: ASK_TEXT } })]);
    expect(r.imported).toBe(2);
    const l = ledger();
    l.sort((a, b) => a.source_ref.localeCompare(b.source_ref));
    expect(l.map((x) => [x.source_ref, x.channel, x.what, x.status])).toEqual([['d1', 'dtna', 'asks', 'pending'], ['d2', 'dtna', 'asks', 'sent']]);
    expect(l[0].fp).toBe(L.asksFp(['CURRENT_STATUS', 'ETR']));
    expect(JSON.stringify(l)).not.toMatch(/EXAMPLE FREIGHTLINER|LAST STATUS/);
  });

  it('wrong caseId, bad caseId, prior episode, another unit, empty text -> skipped', () => {
    const env = setup();
    const r = imp(env, [
      item({ id: 'x1', payload: { caseId: '500gx000009Z9Z9ZZZ', text: ASK_TEXT } }),
      item({ id: 'x2', payload: { caseId: 'not-a-case', text: ASK_TEXT } }),
      item({ id: 'x3', createdAt: iso(NOW - 20 * DAY) }),
      item({ id: 'x4', unit: 'U999' }),
      item({ id: 'x5', payload: { caseId: CASE, text: '' }, preview: 'UPDATE REQUEST\nNEED: 1. ETR' }),
      item({ id: 'x6', payload: null }),
    ]);
    expect(r.rows).toEqual([]);
    expect(r.skipped).toBe(6);
  });

  it('a pending import of the staged asks -> DUPLICATE_PENDING on the next pass', () => {
    const env = setup();
    env.pass();
    const staged = env.fus().find((x) => x.action === 'dtnaUpdateRequest');
    imp(env, [item({ createdAt: iso(NOW + MIN), payload: { caseId: CASE, text: render(staged, 'dtna') } })]);
    env.clock.advance(2 * MIN);
    env.pass();
    expect(env.ctl.followUpGateFor('B12263').gate).toBe('DUPLICATE_PENDING');
  });

  it('a sent import after staging closes the item as sent_seen', () => {
    const env = setup();
    env.pass();
    const staged = env.fus().find((x) => x.action === 'dtnaUpdateRequest');
    imp(env, [item({ state: 'sent', createdAt: iso(NOW + MIN), payload: { caseId: CASE, text: render(staged, 'dtna') } })]);
    env.clock.advance(2 * MIN);
    env.pass();
    const row = env.fus().find((x) => x.followup_id === staged.followup_id);
    expect(row).toMatchObject({ status: 'sent_seen', close_reason: 'our_note' });
  });
});
