// tests/verify-integration-outbound-timers.test.js -- closed outbound callers: extended timers, single attempt, budgets and holds.
// Fake relay seams (spies on the relay exports), fake askOrcha. No network.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const relay = require('../src/orcha/relay');
const V = require('../src/orcha/verify');
const readyNotify = require('../src/scrapers/ready_pickup_notify');
const carrier = require('../src/scrapers/carrier_briefing');

let timers;
function seams(mode, winnable) {
  timers = [];
  vi.spyOn(relay, 'verifyMode').mockReturnValue(mode);
  vi.spyOn(relay, 'quickWinnable').mockReturnValue(winnable);
  vi.spyOn(relay, 'runWithTimeout').mockImplementation((run, o) => { timers.push(o.timeoutMs); return Promise.resolve(run(undefined, {})); });
  vi.spyOn(relay, 'askWithTimeout').mockImplementation((prompt, o) => { timers.push(o.timeoutMs); return Promise.resolve(globalThis.__ask(prompt, o)); });
}
beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { vi.restoreAllMocks(); delete globalThis.__ask; });

describe('pmAlertPlan (finding 1: ONE handler budget shared by the reply and the fan-out)', () => {
  const r = (mode, win) => ({ verifyMode: () => mode, quickWinnable: () => win });
  it('constants', () => {
    expect(V.HANDLER_VERIFY_BUDGET_MS).toBe(85000);
    expect(V.OUTBOUND_VERIFY_EXTRA_MS).toBe(45000);
  });
  it('reply: min(45 s, budget), one attempt; fan-out gets the rest', () => {
    expect(V.pmAlertPlan(r('important', true), 'pm_alert_reply', 0, 45000)).toEqual({ verified: true, timeoutMs: 45000, budgetMs: 43000, attempts: 1, explicitOff: false });
    // both calls answer in 12 s: reply done at 12 s, fan-out has 73 s
    const fan = V.pmAlertPlan(r('important', true), 'pm_alert_fanout', 12000);
    expect(fan).toMatchObject({ verified: true, timeoutMs: 73000, attempts: 1 });
    expect(12000 + fan.timeoutMs).toBeLessThanOrEqual(85000);
  });
  it('reply that used 50 s leaves < 40 s: fan-out is not verified, 30 s, 2 attempts, explicit verify:false', () => {
    expect(V.pmAlertPlan(r('important', true), 'pm_alert_fanout', 50000)).toEqual({ verified: false, timeoutMs: 30000, budgetMs: null, attempts: 2, explicitOff: true });
    expect(V.pmAlertPlan(r('important', true), 'pm_alert_fanout', 45000).verified).toBe(true); // 40 s left is enough
  });
  it('worst case of both calls stays under the 90 s poll deadline', () => {
    const reply = V.pmAlertPlan(r('important', true), 'pm_alert_reply', 0, 45000);
    const fan = V.pmAlertPlan(r('important', true), 'pm_alert_fanout', reply.timeoutMs);
    const total = reply.timeoutMs + (fan.verified ? fan.timeoutMs : fan.timeoutMs * fan.attempts + 1500);
    expect(total).toBeLessThan(90000);
  });
  it('off and not-winnable keep today\'s timers; off adds no explicit option', () => {
    expect(V.pmAlertPlan(r('off', true), 'x', 0, 45000)).toEqual({ verified: false, timeoutMs: 30000, budgetMs: null, attempts: 2, explicitOff: false });
    expect(V.pmAlertPlan(r('important', false), 'x', 0, 45000)).toMatchObject({ verified: false, timeoutMs: 30000, attempts: 2 });
    expect(V.pmAlertPlan(null, 'x', 0)).toMatchObject({ verified: false, timeoutMs: 30000 });
  });
});

describe('ready-pickup notice', () => {
  const FLEET = { '322599': { equipmentId: '322599', operator: 'AZNG', domicileSite: 'AVP40', dealerName: 'Kenworth', offsiteShopEventUrl: 'https://pssmfleet.decisiv.net/fleet/estimates/21318589', offsiteStage: 'ready', offsiteStageDetail: 'Asset Ready', offsiteStageSince: '2026-10-14T12:00:00Z' } };
  let ledger;
  let units;
  function deps(askOrcha) {
    const sent = [];
    return { sent, d: {
      sendToChannel: vi.fn(async (c, m) => { sent.push(m); return { ok: true, ts: '1' }; }), askOrcha,
      resolveOperatorEntry: () => ({ operator: 'AZNG', channelId: 'C1', ownerId: 'U1' }),
      fleetRow: (id) => FLEET[String(id)] || null, loadLedger: () => ledger, saveLedger: (l) => { ledger = l; },
    } };
  }
  let seq = 0;
  beforeEach(() => { ledger = {}; units = { '322599': { equipmentId: '322599', status: 'ready_for_pickup', previousStatus: 'in_repair', statusChangedAt: (2030 + (++seq)) + '-01-01T00:00:00Z' } }; });

  it('verify wanted and Quick winnable: one attempt, timer 75 s, budget timer - 2 s (findings 3 and 4)', async () => {
    seams('important', true);
    const ask = vi.fn(async (p, o) => { o.verifyOut.verify = { hold: false, badge: 'checked', id: 'v1' }; return 'AI READY TEXT'; });
    const { d, sent } = deps(ask);
    await readyNotify.notifyReadyUnits(units, d);
    expect(timers).toEqual([75000]);
    expect(ask.mock.calls[0][1].verify).toEqual({ kind: 'slack-auto', budgetMs: 73000 });
    expect(sent[0]).toContain('AI READY TEXT');
  });
  it('an empty first answer is NOT retried when verification is on (one attempt), then the deterministic fallback is sent', async () => {
    seams('important', true);
    const ask = vi.fn(async () => '');
    const { d, sent } = deps(ask);
    await readyNotify.notifyReadyUnits(units, d);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(sent[0]).toMatch(/ready for pickup/);
  });
  it('hold: the AI text is not sent, the deterministic fallback is (finding 8)', async () => {
    seams('important', true);
    const ask = vi.fn(async (p, o) => { o.verifyOut.verify = { hold: true, badge: 'unverified', id: 'v9' }; return 'UNVERIFIED AI TEXT'; });
    const { d, sent } = deps(ask);
    await readyNotify.notifyReadyUnits(units, d);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('UNVERIFIED AI TEXT');
    expect(sent[0]).toMatch(/ready for pickup/);
  });
  for (const [mode, win] of [['off', true], ['important', false]]) {
    it('verify ' + mode + ' / winnable ' + win + ': today\'s 30 s timer, 2 attempts, no verify options', async () => {
      seams(mode, win);
      const ask = vi.fn(async () => '');
      const { d } = deps(ask);
      await readyNotify.notifyReadyUnits(units, d);
      expect(timers).toEqual([30000, 30000]);
      expect(ask).toHaveBeenCalledTimes(2);
      for (const c of ask.mock.calls) { expect('verify' in c[1]).toBe(false); expect('verifyOut' in c[1]).toBe(false); }
    });
  }
});
describe('carrier briefing safety tip (_askAI)', () => {
  const log = () => {};
  it('wanted + winnable: one attempt, 75 s timer, budget 73 s; timers and budget come from the same number', async () => {
    seams('important', true);
    globalThis.__ask = async (p, o) => { o.verifyOut.verify = { hold: false, id: 'v1' }; return '  tip text  '; };
    const t = await carrier.__test__.askAI('prompt', log);
    expect(t).toBe('tip text');
    expect(timers).toEqual([75000]);
  });
  it('hold: returns empty (existing seasonal-tip path) and logs a warning with the entry id; no retry', async () => {
    seams('important', true);
    const lines = [];
    let n = 0;
    globalThis.__ask = async (p, o) => { n++; o.verifyOut.verify = { hold: true, id: 'v77', reason: 'cap' }; return 'text'; };
    const t = await carrier.__test__.askAI('prompt', (m) => lines.push(m));
    expect(t).toBe('');
    expect(n).toBe(1);
    expect(lines.join('\n')).toContain('v77');
  });
  it('off keeps 2 x 30 s and the original options', async () => {
    seams('off', true);
    const seen = [];
    globalThis.__ask = async (p, o) => { seen.push(o); return ''; };
    await carrier.__test__.askAI('prompt', log);
    expect(timers).toEqual([30000, 30000]);
    expect(seen.every((o) => !('verify' in o) && !('verifyOut' in o))).toBe(true);
  }, 10000);
});
