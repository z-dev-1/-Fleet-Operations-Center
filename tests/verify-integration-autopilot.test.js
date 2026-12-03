// tests/verify-integration-autopilot.test.js -- Quick verify at the follow-up DM step (fake reason, fake Slack, injected relay).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, beforeAll, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
vi.setConfig({ testTimeout: 30000 });
const F = require('./helpers/autopilot-fakes.cjs');
const A = require('../src/scrapers/followup_assist');
const L = require('../src/autopilot/fu-ledger');
const { findJustMeChannel } = require('../src/scrapers/slack_justme_channel');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIN = 60000;
const H = 60 * MIN;
const DAY = 24 * H;
const at = (d, h = 10, m = 0) => new Date(2026, 10, d, h, m).getTime();
const iso = (ms) => new Date(ms).toISOString();
const utcLine = (ms, who, text) => iso(ms).slice(0, 16).replace('T', ' ') + ' ' + who + ': ' + text;
const NOW = at(28, 12);   // Sat 11/28/2026 12:00 local
const EST_URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/900100';
const SERVICE_URL = 'https://aap.example.test/wr/wr-1';
const DEALER = 'Pat Advisor (Example Truck Center)';
const OEM = 'Agent Uptime (Originator: Uptime Center)';
const US = 'Sam Coordinator (Amazon Logistics)';
const CH = { id: 'C0JUSTME1', name: 'just-me', enabled: true, replyMode: 'justme' };
const dfact = (o) => Object.assign({ source: 'decisiv', side: 'dealer', via: 'note' }, o);
const etrFact = (ymd, t) => dfact({ kind: 'etcMention', etcKind: 'repairCompletion', value: ymd, at: iso(t) });
const QUESTION = 'Please approve the estimate so we can proceed, call 555-123-4567 or mail pat@example.test';

// An approved off-site unit whose dealer ETR 11/26 has passed: stages UPDATE_REQUEST_REVISED.
function mkRow(unit, extra) {
  return Object.assign({
    equipmentId: unit || 'U100', assetType: 'tractor', workRequestId: 'wr-1', created: iso(at(10, 8)), lifecycleState: 'Unavailable',
    lifecycleReason: 'Offsite Shop Repair', dealerName: 'Example Truck Center', savedPrimaryComponent: 'Engine', asistSrUrl: EST_URL,
    vendorWorkOrderId: '55', offsiteStage: 'repair', offsiteStageSince: iso(at(24, 9)), estimateStatus: 'approved', serviceUrl: SERVICE_URL,
    offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] }, relayFacts: { facts: [], events: [] },
  }, extra || {});
}
// Same unit with older notes on both sides (judge prompt labels).
const judgeRow = (unit) => mkRow(unit, {
  asistNotes: [
    utcLine(at(23, 9), US, 'Please provide an ETR'),
    utcLine(at(24, 9), DEALER, 'Parts ordered, working on it'),
    utcLine(at(24, 11), OEM, 'DEALER UPDATE — tech is diagnosing'),
  ].join('\n'),
});
// A dealer note that asks us something: stages a dealerQuestion (mode auto).
const questionRow = (unit, text, t) => mkRow(unit, { asistNotes: utcLine(t || at(27, 10), DEALER, text || QUESTION) });

let env;
function setup(o) {
  const x = o || {};
  F.freshDb('fuassist');
  const clock = F.clock(NOW);
  const world = F.mkWorld({ rows: x.rows || [judgeRow()], lastOkAt: NOW - H });
  const autopilot = Object.assign({ followUp: Object.assign({ actions: { offsiteUpdate: { mode: 'off' } } }, x.followUp || {}) }, x.autopilot || {});
  env = F.mkEnv({ clock, world, autopilot });
  F.schema.ensureSchema();
  return env;
}
const pass = () => env.ctl.followUpPassOnce({ now: env.clock.now() });
const fus = (u) => F.cs.listFollowUps({ unitId: u || 'U100', limit: 50 });
const setFu = (patch) => { const r = env.ap.setConfig({ followUp: patch }); expect(r.ok).toBe(true); };
const sqlRow = (id) => F.engine.prepare('SELECT * FROM ap_followup WHERE followup_id = ?').get(id);

function memStore(data) {
  const d = Object.assign({ slackChannelWatchConfig: { enabled: true, channels: [CH] }, operatorChannels: { operators: [] } }, data || {});
  const loads = [];
  return { data: d, loads, load: (k, fb) => { loads.push(k); return k in d ? JSON.parse(JSON.stringify(d[k])) : fb; }, save: () => { throw new Error('assist must not save'); } };
}
function fakeSlack(over) {
  const s = Object.assign({
    sent: [],
    auth: { authenticated: true, userId: 'U123' },
    sendImpl: null,
  }, over || {});
  s.checkLiveAuth = vi.fn(async () => s.auth);
  s.sendToChannel = vi.fn(async (id, text) => { s.sent.push({ id, text }); if (s.sendImpl) return s.sendImpl(id, text); return { ts: '1' }; });
  return s;
}
/** reason() fake dispatching on label; every call recorded. */
function fakeReason(handlers) {
  const h = handlers || {};
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    const k = String(opts.label || '').replace('autopilot-followup-', '');
    const v = h[k];
    if (typeof v === 'function') return v(opts);
    if (v && v.__throw) throw new Error('boom');
    if (v && v.__fail) return { ok: false, data: null, raw: '', aiUsed: false, error: v.__fail };
    return { ok: true, data: v || { decision: 'send', revisitDate: null, reason: 'ok' }, raw: '', aiUsed: true, error: null };
  };
  fn.calls = calls;
  fn.of = (k) => calls.filter((c) => c.label === 'autopilot-followup-' + k);
  return fn;
}
const silent = { debug() {}, info() {}, warn() {} };
function mkDeps(o) {
  const x = o || {};
  return {
    reason: x.reason || fakeReason(x.handlers),
    slack: x.slack || fakeSlack(),
    store: x.store || memStore(x.data),
    cluster: x.cluster || { mayRunProduction: () => true },
    findJustMeChannel,
    clock: () => env.clock.now(),
    logger: silent,
  };
}
const run = (deps) => A.runOnce(env.ap, deps);

beforeEach(() => { A._resetForTests(); vi.restoreAllMocks(); });
afterEach(() => { vi.useRealTimers(); });

const modeOn = () => 'important';
const modeOff = () => 'off';

describe('Quick verify: follow-up suggest (fail-closed, SPEC 14)', () => {
  const question = (u) => fus(u || 'U300').find((r) => r.action === 'dealerQuestion');

  it('the suggest call is tagged; judge and commitment are verify:false; off mode adds nothing', async () => {
    setup({ rows: [questionRow('U300')] });
    pass();
    const deps = mkDeps({ handlers: { suggest: { answer: 'Approved, go ahead' } } });
    deps.verifyMode = modeOn;
    await run(deps);
    const s = deps.reason.of('suggest')[0];
    expect(s.verify).toMatchObject({ kind: 'followup-suggest' });
    expect(s.verify.ref).toBe(question().followup_id);
    for (const c of deps.reason.calls.filter((x) => x.label !== 'autopilot-followup-suggest')) expect(c.verify).toBe(false);

    setup({ rows: [questionRow('U300')] });
    pass();
    const off = mkDeps({ handlers: { suggest: { answer: 'Approved, go ahead' } } });
    off.verifyMode = modeOff;
    await run(off);
    for (const c of off.reason.calls) expect('verify' in c).toBe(false);
  });

  it('hold: the suggestion line is withheld, the deterministic DM is still sent exactly once, no retry', async () => {
    setup({ rows: [questionRow('U300')] });
    pass();
    const q = question();
    const deps = mkDeps({ handlers: { suggest: () => ({ ok: false, data: null, raw: '', aiUsed: false, error: 'verify-hold' }) } });
    deps.verifyMode = modeOn;
    const r = await run(deps);
    expect(r.dms).toBe(1);
    expect(deps.slack.sendToChannel).toHaveBeenCalledTimes(1);
    const text = deps.slack.sendToChannel.mock.calls[0][1];
    expect(text).not.toContain('SUGGESTED ANSWER');
    expect(text).toContain('Example Truck Center asked');
    expect(deps.reason.of('suggest')).toHaveLength(1);
    expect(sqlRow(q.followup_id)).toMatchObject({ status: 'sent_dm', dm_attempts: 1 });
    await run(deps);
    expect(deps.slack.sendToChannel).toHaveBeenCalledTimes(1);
    expect(deps.reason.of('suggest')).toHaveLength(1);
  });

  it('ok and corrected results send the (corrected) suggestion as before', async () => {
    setup({ rows: [questionRow('U300')] });
    pass();
    const deps = mkDeps({ handlers: { suggest: { answer: 'Corrected: approve after the tech confirms' } } });
    deps.verifyMode = modeOn;
    await run(deps);
    const text = deps.slack.sendToChannel.mock.calls[0][1];
    expect(text.split('\n').find((l) => l.startsWith('SUGGESTED ANSWER'))).toContain('Corrected: approve after the tech confirms');
  });
});