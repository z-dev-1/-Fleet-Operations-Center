// tests/reason-verify.test.js -- reason() forwarding of verify options (injected fake relay).
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { reason, DEFAULT_TIMEOUT_MS } = require('../src/orcha/reason');
const V = require('../src/orcha/verify');

function fakeRelay(o) {
  const x = o || {};
  const calls = [];
  const timers = [];
  const relay = {
    calls, timers,
    ask: vi.fn(async (p, opts) => { calls.push(opts); if (x.afterAsk) x.afterAsk(opts); return x.answer || '{"ok":1}'; }),
    runWithTimeout: (run, ro) => { timers.push(ro.timeoutMs); return Promise.resolve(run(undefined, {})); },
  };
  if (x.mode) {
    relay.verifyMode = () => x.mode;
    relay.verifyWanted = (source, opts) => (x.wanted === undefined ? true : x.wanted) && !(opts && opts.verify === false);
    relay.quickWinnable = () => (x.winnable === undefined ? true : x.winnable);
  }
  return relay;
}

describe('reason() with verify', () => {
  it('constants stay in sync with verify.js', () => {
    expect(V.VERIFY_EXTRA_MS).toBe(60000);
  });

  it('off mode and relays without verify support build identical askOpts and timers', async () => {
    for (const relay of [fakeRelay({ mode: 'off' }), fakeRelay()]) {
      const r = await reason({ prompt: 'p', source: 'repair_timeline', timeoutMs: 20000, _relay: relay, requestId: 'r1', priority: 'low' });
      expect(r.ok).toBe(true);
      expect(r.verify).toBeUndefined();
      expect(relay.calls[0]).toEqual({ signal: undefined, requestId: 'r1', priority: 'low', source: 'repair_timeline', isolated: false });
      expect(relay.timers[0]).toBe(20000);
    }
  });

  it('a source-table call gets verifyOut, a budget and the extended timer when Quick is winnable', async () => {
    const relay = fakeRelay({ mode: 'important', afterAsk: (o) => { o.verifyOut.verify = { badge: 'checked', hold: false }; } });
    const r = await reason({ prompt: 'p', source: 'repair_timeline', timeoutMs: 20000, _relay: relay });
    expect(relay.timers[0]).toBe(80000);
    expect(relay.calls[0].verify).toEqual({ budgetMs: 78000 });
    expect(typeof relay.calls[0].verifyOut).toBe('object');
    expect(r.verify).toEqual({ badge: 'checked', hold: false });
  });

  it('an explicit tag is merged with the budget', async () => {
    const relay = fakeRelay({ mode: 'important' });
    await reason({ prompt: 'p', source: 'autopilot-followup', timeoutMs: 30000, verify: { kind: 'followup-suggest', ref: 'fu-1' }, _relay: relay });
    expect(relay.calls[0].verify).toEqual({ kind: 'followup-suggest', ref: 'fu-1', budgetMs: 88000 });
    expect(relay.timers[0]).toBe(90000);
  });

  it('keeps the base timer when Quick cannot answer (finding: Orcha/Claude deadlines unchanged)', async () => {
    const relay = fakeRelay({ mode: 'important', winnable: false });
    await reason({ prompt: 'p', source: 'repair_timeline', timeoutMs: 20000, _relay: relay });
    expect(relay.timers[0]).toBe(20000);
    expect(relay.calls[0].verify).toBeUndefined();
  });

  it('verify:false is forwarded in non-off modes and never extends the timer', async () => {
    const relay = fakeRelay({ mode: 'everything' });
    await reason({ prompt: 'p', source: 'autopilot-followup', verify: false, timeoutMs: 30000, _relay: relay });
    expect(relay.calls[0].verify).toBe(false);
    expect(relay.calls[0].verifyOut).toBeUndefined();
    expect(relay.timers[0]).toBe(30000);
  });

  it('a held result becomes ok:false verify-hold', async () => {
    const relay = fakeRelay({ mode: 'important', afterAsk: (o) => { o.verifyOut.verify = { badge: 'unverified', hold: true }; } });
    const r = await reason({ prompt: 'p', source: 'relay_reconcile', timeoutMs: 20000, _relay: relay });
    expect(r).toMatchObject({ ok: false, error: 'verify-hold', aiUsed: false });
    expect(V.holdFromReason(r)).toBe(true);
  });

  it('never copies private __ options from the caller', async () => {
    const relay = fakeRelay({ mode: 'important' });
    await reason({ prompt: 'p', source: 'repair_timeline', __laneOut: {}, __verifyInternal: true, __quickOnly: true, _relay: relay });
    const keys = Object.keys(relay.calls[0]);
    expect(keys.some((k) => k.startsWith('__'))).toBe(false);
  });

  it('default timeout is unchanged', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(90000);
  });
});
