// tests/orcha-startup-stagger.test.js — startup AI stagger: gated background
// sources wait for their offset and run one at a time during the startup
// window; briefing and everything outside the window run immediately.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'startup-stagger-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const relay = require('../src/orcha/relay');
const { create } = require('../src/orcha/startup-stagger');

const quiet = { info() {}, warn() {}, error() {} };
function make() {
  return create({
    now: () => Date.now(),
    setTimeout: (...a) => setTimeout(...a),
    clearTimeout: (h) => clearTimeout(h),
    logger: quiet,
  });
}
function watch(p) {
  const s = { done: false, value: undefined, error: undefined };
  p.then((v) => { s.done = true; s.value = v; }, (e) => { s.done = true; s.error = e; });
  return s;
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => {
  relay.__test__.setStagger(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('startup-stagger', () => {
  it('inactive before markStart, after the window, and for briefing/unknown sources', () => {
    const s = make();
    expect(s.acquire('repair_timeline')).toBeNull();
    expect(s.active()).toBe(false);
    s.markStart();
    expect(s.active()).toBe(true);
    expect(s.acquire('briefing')).toBeNull();
    expect(s.acquire('chat')).toBeNull();
    expect(s.acquire('unknown')).toBeNull();
    expect(s.acquire('breakdown_analysis')).toBeNull(); // History tab: interactive, never held
    vi.setSystemTime(1_000_000 + 360000);
    expect(s.active()).toBe(false);
    expect(s.acquire('repair_timeline')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds each gated source until its offset', async () => {
    const s = make();
    s.markStart();
    const w = watch(s.acquire('repair_timeline'));
    await vi.advanceTimersByTimeAsync(44999);
    expect(w.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.done).toBe(true);
    expect(typeof w.value).toBe('function');
    w.value();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gated jobs run one at a time in the window', async () => {
    const s = make();
    s.markStart();
    const a = watch(s.acquire('repair_timeline'));
    const b = watch(s.acquire('repair_intel_analysis'));
    await vi.advanceTimersByTimeAsync(45000);
    expect(a.done).toBe(true);
    await vi.advanceTimersByTimeAsync(35000); // t = 80 s, past repair_intel_analysis's 75 s
    expect(b.done).toBe(false);
    a.value();
    a.value(); // idempotent
    await vi.advanceTimersByTimeAsync(0);
    expect(b.done).toBe(true);
    b.value();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('window end releases every waiter even if a holder never releases', async () => {
    const s = make();
    s.markStart();
    const a = watch(s.acquire('repair_timeline'));
    const b = watch(s.acquire('repair_intel_analysis'));
    const c = watch(s.acquire('autopilot'));
    await vi.advanceTimersByTimeAsync(359999);
    expect(a.done).toBe(true);
    expect(b.done).toBe(false);
    expect(c.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(b.done).toBe(true);
    expect(c.done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('abort while waiting rejects AbortError and passes the lane on', async () => {
    const s = make();
    s.markStart();
    const a = watch(s.acquire('repair_timeline'));
    const ac = new AbortController();
    const b = watch(s.acquire('repair_intel_analysis', ac.signal));
    const c = watch(s.acquire('reason:relay-reconcile'));
    await vi.advanceTimersByTimeAsync(45000);
    expect(a.done).toBe(true);
    ac.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(b.done).toBe(true);
    expect(b.error && b.error.name).toBe('AbortError');
    await vi.advanceTimersByTimeAsync(65000); // t = 110 s, past c's 105 s
    expect(c.done).toBe(false); // a still holds the lane
    a.value();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.done).toBe(true);
    c.value();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('startup-stagger relay integration', () => {
  it('repair_timeline waits for its offset; the timeout counts from release', async () => {
    const s = make();
    relay.__test__.setStagger(s);
    s.markStart();
    const ask = vi.spyOn(relay, 'ask').mockImplementation(() => new Promise(() => {}));
    const w = watch(relay.askWithTimeout('q', { source: 'repair_timeline', timeoutMs: 1000, timeoutResult: '' }));
    await vi.advanceTimersByTimeAsync(44999);
    expect(ask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(w.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.done).toBe(true);
    expect(w.value).toBe('');
  });

  it('briefing is never held', async () => {
    const s = make();
    relay.__test__.setStagger(s);
    s.markStart();
    const ask = vi.spyOn(relay, 'ask').mockImplementation(() => new Promise(() => {}));
    const w = watch(relay.askWithTimeout('q', { source: 'briefing', timeoutMs: 1000, timeoutResult: '' }));
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(w.value).toBe('');
  });

  it('breakdown_analysis (History tab) is never held', async () => {
    const s = make();
    relay.__test__.setStagger(s);
    s.markStart();
    const ask = vi.spyOn(relay, 'ask').mockImplementation(() => new Promise(() => {}));
    const w = watch(relay.askWithTimeout('q', { source: 'breakdown_analysis', timeoutMs: 1000, timeoutResult: '' }));
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(w.value).toBe('');
  });

  it('user-triggered relay-reconcile (stagger: false) is never held; the background path is', async () => {
    const s = make();
    relay.__test__.setStagger(s);
    s.markStart();
    const run = vi.fn(() => new Promise(() => {}));
    const user = watch(relay.runWithTimeout(run, { source: 'reason:relay-reconcile', stagger: false, timeoutMs: 1000, timeoutResult: 'u' }));
    expect(run).toHaveBeenCalledTimes(1);
    const bg = watch(relay.runWithTimeout(run, { source: 'reason:relay-reconcile', stagger: true, timeoutMs: 1000, timeoutResult: 'b' }));
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(user.value).toBe('u');
    expect(bg.done).toBe(false);
    await vi.advanceTimersByTimeAsync(104000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(bg.value).toBe('b');
  });

  it('without markStart runWithTimeout arms its timer synchronously', async () => {
    relay.__test__.setStagger(make());
    const before = vi.getTimerCount();
    const w = watch(relay.runWithTimeout(() => new Promise(() => {}), { source: 'repair_timeline', timeoutMs: 1000, timeoutResult: 'x' }));
    expect(vi.getTimerCount()).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(w.value).toBe('x');
  });
});
