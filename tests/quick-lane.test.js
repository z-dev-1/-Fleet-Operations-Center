// tests/quick-lane.test.js
// Amazon Quick lane (src/orcha/quick-lane.js, design 2.6). A fake transport is injected
// through transportFactory; one block uses the real createQuickTransport with a fake
// electron and fake credentials. No vi.mock, no real Electron, no network.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createQuickLane, MAX_PROMPT_CHARS, WARM_RETRY_MS } = require('../src/orcha/quick-lane');
const { createQuickTransport } = require('../src/quick/transport');

const SENTINEL = 'SENTINEL_q9c2_DO_NOT_LOG';

function fakeTransport(o = {}) {
  const st = { env: 'electron', window: o.ready === false ? 'none' : 'ready', ready: o.ready !== false, connecting: false, socket: 'open', demux: true, activeAsks: 0 };
  const calls = [];
  const t = {
    st,
    tpl: o.tpl !== false,
    isReady: o.ready !== false,
    calls,
    state: vi.fn(() => ({ ...st })),
    ready: vi.fn(() => t.isReady),
    hasTemplate: vi.fn(() => t.tpl),
    warm: vi.fn(async () => { if (t.warmImpl) return t.warmImpl(); t.isReady = true; }),
    ask: vi.fn((req, opts) => new Promise((resolve, reject) => { calls.push({ req, opts, resolve, reject }); })),
    cancel: vi.fn(),
    connect: vi.fn(async () => ({ ok: true, threadMode: 'fresh' })),
    forget: vi.fn(async () => ({ ok: true })),
    close: vi.fn(),
    idleCheck: vi.fn(),
    reloadTemplate: vi.fn(async () => {}),
    templateInfo: vi.fn(() => ({ capturedAt: '2026-11-30T00:00:00.000Z', threadMode: 'fresh', threadKey: true,
      toggles: { privateMode: 'private_mode', webSearch: null, actions: null, agentId: null }, probedWith: null })),
    configure: vi.fn(),
  };
  return t;
}

function setup(o = {}) {
  const t = o.transport || fakeTransport(o);
  const logs = [];
  const logger = {
    debug: (m) => logs.push(['debug', String(m)]),
    info: (m) => logs.push(['info', String(m)]),
    warn: (m) => logs.push(['warn', String(m)]),
    error: (m) => logs.push(['error', String(m)]),
  };
  const transportFactory = vi.fn(() => t);
  const lane = createQuickLane({ transportFactory, logger, keepWarm: o.keepWarm });
  return { lane, t, logs, transportFactory };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const codeOf = async (p) => { try { await p; return 'resolved'; } catch (e) { return e.code; } };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('queue, rank and concurrency', () => {
  it('concurrency 2: three asks run 2 at once and queue the third (AC12)', async () => {
    const { lane, t } = setup();
    const ps = [lane.ask('a'), lane.ask('b'), lane.ask('c')];
    await flush();
    expect(t.calls).toHaveLength(2);
    expect(lane.stats()).toMatchObject({ active: 2, queued: 1, max: 2 });
    expect(lane.load()).toBe(3);
    t.calls[0].resolve({ text: 'A', segments: 1 });
    await flush();
    expect(t.calls).toHaveLength(3);
    t.calls[1].resolve({ text: 'B', segments: 1 });
    t.calls[2].resolve({ text: 'C', segments: 1 });
    expect(await Promise.all(ps)).toEqual(['A', 'B', 'C']);
    expect(lane.load()).toBe(0);
  });

  it('a high-ranked ask queued behind low asks starts first (AC12)', async () => {
    const { lane, t } = setup();
    lane.ask('r1', { rank: 3 }); lane.ask('r2', { rank: 3 });
    lane.ask('low', { rank: 3 });
    lane.ask('unranked');
    lane.ask('high', { rank: 0 });
    await flush();
    t.calls[0].resolve({ text: 'x', segments: 1 });
    await flush();
    expect(t.calls[2].req.text).toBe('high');
    t.calls[1].resolve({ text: 'x', segments: 1 });
    await flush();
    expect(t.calls[3].req.text).toBe('low'); // unranked counts as 2 only for ranked inserts (aki-lane rule)
  });

  it('concurrency 1 runs one at a time; demux=false forces 1', async () => {
    const a = setup();
    a.lane.configure({ concurrency: 1 });
    a.lane.ask('x'); a.lane.ask('y');
    await flush();
    expect(a.t.calls).toHaveLength(1);

    const b = setup();
    b.t.st.demux = false;
    b.lane.ask('x'); b.lane.ask('y');
    await flush();
    expect(b.t.calls).toHaveLength(1);
    expect(b.lane.stats().demux).toBe(false);
  });

  it('configure clamps and pushes {agentId, privateMode, chatUrl} to the transport', () => {
    const { lane, t, logs } = setup();
    lane.stats();
    expect(lane.configure({ concurrency: 9, timeoutMs: 5, agentId: 'bad agent', privateMode: false, chatUrl: 'https://evil.example/' }))
      .toEqual({ concurrency: 2, timeoutMs: 120000, agentId: '', privateMode: false, chatUrl: '' });
    expect(t.configure).toHaveBeenLastCalledWith({ agentId: '', privateMode: false, chatUrl: '' });
    expect(logs.some(([l, m]) => l === 'warn' && m === '[quick] invalid agentId (not logged)')).toBe(true);
    const url = 'https://eu-west-1.quicksight.aws.amazon.com/sn/x';
    lane.configure({ agentId: 'agent-1', chatUrl: url });
    expect(t.configure).toHaveBeenLastCalledWith({ agentId: 'agent-1', privateMode: false, chatUrl: url });
  });
});

describe('abort, timeout, prompt checks', () => {
  it('abort while queued removes it from the queue (AC14)', async () => {
    const { lane, t } = setup();
    lane.configure({ concurrency: 1 });
    lane.ask('a');
    const ac = new AbortController();
    const p = lane.ask('b', { signal: ac.signal });
    await flush();
    expect(lane.stats().queued).toBe(1);
    ac.abort();
    expect(await codeOf(p)).toBe('ABORTED');
    expect(lane.stats().queued).toBe(0);
    expect(t.calls).toHaveLength(1);
  });

  it('abort while running rejects ABORTED within 100 ms, cancels, and frees the slot (AC14)', async () => {
    const { lane, t } = setup();
    lane.configure({ concurrency: 1 });
    const ac = new AbortController();
    const p = lane.ask('a', { signal: ac.signal });
    lane.ask('b');
    await flush();
    ac.abort();
    let code = null;
    p.catch((e) => { code = e.code; });
    await vi.advanceTimersByTimeAsync(100);
    expect(code).toBe('ABORTED');
    expect(t.cancel).toHaveBeenCalledWith(t.calls[0].req.id);
    expect(t.calls).toHaveLength(2);
    t.calls[0].resolve({ text: 'late', segments: 1 });
    await flush();
    expect(lane.stats()).toMatchObject({ aborted: 1, ok: 0 });
  });

  it('an already aborted signal → ABORTED without a transport call', async () => {
    const { lane, t } = setup();
    const ac = new AbortController(); ac.abort();
    expect(await codeOf(lane.ask('x', { signal: ac.signal }))).toBe('ABORTED');
    expect(t.ask).not.toHaveBeenCalled();
  });

  it('the main timeout rejects QUICK_TIMEOUT and calls cancel', async () => {
    const { lane, t } = setup();
    lane.configure({ timeoutMs: 10000 });
    const p = lane.ask('x');
    p.catch(() => {});
    await flush();
    expect(t.calls[0].opts).toEqual({ timeoutMs: 10000 });
    await vi.advanceTimersByTimeAsync(10000);
    expect(await codeOf(p)).toBe('QUICK_TIMEOUT');
    expect(t.cancel).toHaveBeenCalledWith(t.calls[0].req.id);
    expect(lane.stats().timeouts).toBe(1);
  });

  it('empty and too-long prompts are rejected before the transport', async () => {
    const { lane, t } = setup();
    expect(await codeOf(lane.ask('   '))).toBe('QUICK_EMPTY_PROMPT');
    expect(await codeOf(lane.ask('x'.repeat(MAX_PROMPT_CHARS + 1)))).toBe('QUICK_PROMPT_TOO_LONG');
    expect(lane.stats().tooLong).toBe(1);
    expect(t.ask).not.toHaveBeenCalled();
    const ok = lane.ask('x'.repeat(MAX_PROMPT_CHARS));
    await flush();
    t.calls[0].resolve({ text: 'fine', segments: 1 });
    expect(await ok).toBe('fine');
  });

  it('ask forwards id, text, agentId and privateMode to the transport', async () => {
    const { lane, t } = setup();
    lane.configure({ agentId: 'ag-1', privateMode: false });
    lane.ask('hello', { requestId: 'r-9' });
    await flush();
    expect(t.calls[0].req).toEqual({ id: expect.stringContaining('r-9'), text: 'hello', agentId: 'ag-1', privateMode: false, coldOk: false });
  });
});

describe('availability', () => {
  it('matrix: no electron, not configured, connecting, needs-connect, auth, warming, ready', async () => {
    const a = setup(); a.t.st.env = 'node';
    expect(a.lane.available()).toBe(false);
    expect(a.lane.availabilityCode()).toBe('QUICK_NO_ELECTRON');
    expect(a.lane.stats().state).toBe('not-configured');

    const b = setup({ tpl: false });
    expect(b.lane.available()).toBe(false);
    expect(b.lane.availabilityCode()).toBe('QUICK_NOT_CONFIGURED');
    expect(b.lane.stats()).toMatchObject({ state: 'not-configured', configured: false });

    const c = setup();
    expect(c.lane.available()).toBe(true);
    expect(c.lane.availabilityCode()).toBeNull();
    expect(c.lane.stats()).toMatchObject({ state: 'up', configured: true });

    const d = setup({ ready: false });
    d.t.warmImpl = async () => { throw Object.assign(new Error('x'), { code: 'QUICK_AUTH' }); };
    await d.lane.warm();
    expect(d.lane.available()).toBe(false);
    expect(d.lane.availabilityCode()).toBe('QUICK_AUTH');
    expect(d.lane.stats().state).toBe('auth');
    expect(d.logs.some(([l, m]) => l === 'warn' && m === '[quick] warm failed code=QUICK_AUTH')).toBe(true);

    const e = setup({ ready: false });
    e.t.warmImpl = async () => { throw Object.assign(new Error('x'), { code: 'QUICK_NEEDS_CONNECT' }); };
    await e.lane.warm();
    expect(e.lane.availabilityCode()).toBe('QUICK_NEEDS_CONNECT');
    expect(e.lane.stats().state).toBe('needs-connect');
  });

  it('warming: available() calls warm once, rate-limited to 60 s', async () => {
    const { lane, t } = setup({ ready: false });
    t.warmImpl = async () => { throw Object.assign(new Error('x'), { code: 'QUICK_LOAD_FAILED' }); };
    lane.test('x').catch(() => {}); // arms the lane (test does not call warm)
    await flush();
    expect(t.warm).not.toHaveBeenCalled();
    expect(lane.available()).toBe(false);
    expect(lane.availabilityCode()).toBe('QUICK_WARMING');
    await flush();
    expect(t.warm).toHaveBeenCalledTimes(1);
    expect(lane.stats().state).toBe('warming');
    lane.available(); lane.available();
    await vi.advanceTimersByTimeAsync(WARM_RETRY_MS - 1000);
    lane.available();
    expect(t.warm).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    lane.available();
    await flush();
    expect(t.warm).toHaveBeenCalledTimes(2);
  });

  it('arming: a fresh lane never warms from available(); after an external warm() it does', async () => {
    const { lane, t } = setup({ ready: false });
    t.warmImpl = async () => { throw Object.assign(new Error('x'), { code: 'QUICK_LOAD_FAILED' }); };
    expect(lane.available()).toBe(false);
    expect(lane.availabilityCode()).toBe('QUICK_WARMING');
    await flush();
    expect(t.warm).not.toHaveBeenCalled();
    await lane.warm();
    expect(t.warm).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WARM_RETRY_MS);
    lane.available();
    await flush();
    expect(t.warm).toHaveBeenCalledTimes(2);
  });

  it('connect() arms the lane', async () => {
    const { lane, t } = setup({ ready: false });
    t.warmImpl = async () => {};
    await lane.connect({});
    lane.available();
    await flush();
    expect(t.warm).toHaveBeenCalledTimes(1);
  });

  it('warm(): single flight, nothing without a template or outside Electron', async () => {
    const a = setup({ ready: false });
    let release;
    a.t.warmImpl = () => new Promise((r) => { release = r; });
    const p1 = a.lane.warm();
    const p2 = a.lane.warm();
    expect(p1).toBe(p2);
    await flush();
    release();
    expect(await p1).toBe(true);
    expect(a.t.warm).toHaveBeenCalledTimes(1);

    const b = setup({ tpl: false, ready: false });
    expect(await b.lane.warm()).toBe(false);
    expect(b.t.warm).not.toHaveBeenCalled();
    const c = setup({ ready: false }); c.t.st.env = 'node';
    expect(await c.lane.warm()).toBe(false);
    expect(c.t.warm).not.toHaveBeenCalled();
  });

  it('a QUICK_CONNECTING warm rejection changes nothing and does not consume the rate limit', async () => {
    const { lane, t } = setup({ ready: false });
    t.warmImpl = async () => { throw Object.assign(new Error('x'), { code: 'QUICK_CONNECTING' }); };
    await lane.warm();
    t.warmImpl = async () => { t.isReady = true; };
    await lane.warm();
    expect(t.warm).toHaveBeenCalledTimes(2);
    expect(lane.available()).toBe(true);
  });

  it('connecting:true → unavailable with QUICK_CONNECTING, no warm, test rejects QUICK_CONNECTING (AC26)', async () => {
    const { lane, t } = setup({ ready: false });
    await lane.warm();
    t.isReady = false;
    t.warm.mockClear();
    t.st.connecting = true;
    await vi.advanceTimersByTimeAsync(WARM_RETRY_MS);
    expect(lane.available()).toBe(false);
    expect(lane.availabilityCode()).toBe('QUICK_CONNECTING');
    await lane.warm();
    await flush();
    expect(t.warm).not.toHaveBeenCalled();
    expect(await codeOf(lane.test('x'))).toBe('QUICK_CONNECTING');
    expect(await codeOf(lane.ask('x'))).toBe('QUICK_CONNECTING');
    expect(t.ask).not.toHaveBeenCalled();
  });

  it('ask on an unavailable lane rejects with availabilityCode', async () => {
    const { lane } = setup({ tpl: false });
    expect(await codeOf(lane.ask('x'))).toBe('QUICK_NOT_CONFIGURED');
  });
});

describe('test()', () => {
  it('bypasses warming and runs with coldOk:true and its own timeout', async () => {
    const { lane, t } = setup({ ready: false });
    const p = lane.test('Reply with exactly PONG', { timeoutMs: 90000 });
    await flush();
    expect(t.calls[0].req.coldOk).toBe(true);
    expect(t.calls[0].opts).toEqual({ timeoutMs: 90000 });
    t.calls[0].resolve({ text: 'PONG', segments: 1 });
    expect(await p).toBe('PONG');
  });

  it('rejects QUICK_NOT_CONFIGURED without a template and QUICK_NEEDS_CONNECT when stale', async () => {
    const a = setup({ tpl: false });
    expect(await codeOf(a.lane.test('x'))).toBe('QUICK_NOT_CONFIGURED');
    const b = setup({ ready: false });
    b.t.warmImpl = async () => { throw Object.assign(new Error('x'), { code: 'QUICK_NEEDS_CONNECT' }); };
    await b.lane.warm();
    expect(await codeOf(b.lane.test('x'))).toBe('QUICK_NEEDS_CONNECT');
  });
});

describe('QUICK_BUSY, stale template, auth', () => {
  it('QUICK_BUSY is requeued once after 250 ms; a second QUICK_BUSY rejects', async () => {
    const { lane, t } = setup();
    const p = lane.ask('x');
    p.catch(() => {});
    await flush();
    t.calls[0].reject(Object.assign(new Error('b'), { code: 'QUICK_BUSY' }));
    await vi.advanceTimersByTimeAsync(200);
    expect(t.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.calls).toHaveLength(2);
    t.calls[1].reject(Object.assign(new Error('b'), { code: 'QUICK_BUSY' }));
    expect(await codeOf(p)).toBe('QUICK_BUSY');
    expect(lane.stats().active).toBe(0);
  });

  it('3 × QUICK_NO_RESPONSE with started:false → needs-connect; cleared by reloadTemplate', async () => {
    const { lane, t, logs } = setup();
    for (let i = 0; i < 3; i++) {
      const p = lane.ask('x'); p.catch(() => {});
      await flush();
      t.calls[i].reject(Object.assign(new Error('n'), { code: 'QUICK_NO_RESPONSE', started: false }));
      await codeOf(p);
    }
    expect(lane.stats().state).toBe('needs-connect');
    expect(lane.availabilityCode()).toBe('QUICK_NEEDS_CONNECT');
    expect(lane.available()).toBe(false);
    expect(logs.filter(([l, m]) => l === 'warn' && m.includes('QUICK_NEEDS_CONNECT'))).toHaveLength(1);
    await lane.reloadTemplate();
    expect(t.reloadTemplate).toHaveBeenCalled();
    expect(lane.available()).toBe(true);
  });

  it('3 × QUICK_SERVER_ERROR with started:true → no change; a success resets the counter', async () => {
    const { lane, t } = setup();
    let i = 0;
    const run = async (fn) => { const p = lane.ask('x'); p.catch(() => {}); await flush(); fn(t.calls[i++]); await codeOf(p); };
    for (let k = 0; k < 3; k++) await run((c) => c.reject(Object.assign(new Error('s'), { code: 'QUICK_SERVER_ERROR', started: true })));
    expect(lane.stats().state).toBe('up');
    await run((c) => c.reject(Object.assign(new Error('s'), { code: 'QUICK_SERVER_ERROR', started: false })));
    await run((c) => c.reject(Object.assign(new Error('s'), { code: 'QUICK_SERVER_ERROR', started: false })));
    await run((c) => c.resolve({ text: 'ok', segments: 1 }));
    await run((c) => c.reject(Object.assign(new Error('s'), { code: 'QUICK_SERVER_ERROR', started: false })));
    expect(lane.stats().state).toBe('up');
  });

  it('QUICK_AUTH from an ask sets state auth until the next success', async () => {
    const { lane, t } = setup();
    const p = lane.ask('x'); p.catch(() => {});
    await flush();
    t.calls[0].reject(Object.assign(new Error('a'), { code: 'QUICK_AUTH' }));
    await codeOf(p);
    t.isReady = false;
    expect(lane.stats().state).toBe('auth');
    expect(lane.availabilityCode()).toBe('QUICK_AUTH');
    t.isReady = true;
    expect(lane.available()).toBe(true);
    expect(lane.stats().state).toBe('up');
  });

  it('markState down/up', () => {
    const { lane } = setup();
    lane.markState('down');
    expect(lane.stats().state).toBe('down');
    lane.markState('up');
    expect(lane.stats().state).toBe('up');
  });
});

describe('logging and stats', () => {
  it('one content-free line per call with segments=; the sentinel is never logged or in stats (AC15)', async () => {
    const { lane, t, logs } = setup();
    const p = lane.ask(SENTINEL + ' prompt', { requestId: 'req-1', isolated: true });
    await flush();
    t.calls[0].resolve({ text: 'echo ' + SENTINEL, segments: 2 });
    await p;
    const p2 = lane.ask(SENTINEL, { requestId: 'req-2' }); p2.catch(() => {});
    await flush();
    t.calls[1].reject(Object.assign(new Error(SENTINEL), { code: 'QUICK_SERVER_ERROR', started: true, segments: 1 }));
    await codeOf(p2);
    const lines = logs.filter(([, m]) => m.startsWith('[quick] req-'));
    expect(lines.map(([, m]) => m.replace(/ \d+ms /, ' Nms '))).toEqual([
      `[quick] req-1 outcome=ok Nms text=${('echo ' + SENTINEL).length}ch in=${(SENTINEL + ' prompt').length}ch segments=2 [isolated]`,
      `[quick] req-2 outcome=QUICK_SERVER_ERROR Nms text=0ch in=${SENTINEL.length}ch segments=1`,
    ]);
    for (const [, m] of logs) expect(m).not.toContain(SENTINEL);
    expect(JSON.stringify(lane.stats())).not.toContain(SENTINEL);
  });

  it('stats() shape incl. switch status, threadMode and demux', () => {
    const { lane } = setup();
    lane.configure({ agentId: 'ag-1' });
    const s = lane.stats();
    expect(s).toMatchObject({
      state: 'up', configured: true, active: 0, queued: 0, max: 2,
      calls: 0, ok: 0, failed: 0, timeouts: 0, aborted: 0, tooLong: 0, incomplete: 0, demuxLost: 0, unattributed: 0,
      lastLatencyMs: null, lastErrorCode: null,
      privateMode: 'on', webSearch: 'unsupported', actions: 'unsupported', agentId: 'unsupported',
      threadMode: 'fresh', demux: true,
    });
  });

  it('QUICK_DEMUX_LOST and QUICK_INCOMPLETE are counted', async () => {
    const { lane, t } = setup();
    const a = lane.ask('x'); const b = lane.ask('y');
    a.catch(() => {}); b.catch(() => {});
    await flush();
    t.st.demux = false;
    t.calls[0].reject(Object.assign(new Error('d'), { code: 'QUICK_DEMUX_LOST' }));
    t.calls[1].reject(Object.assign(new Error('d'), { code: 'QUICK_DEMUX_LOST' }));
    await codeOf(a); await codeOf(b);
    const c = lane.ask('z'); c.catch(() => {});
    await flush();
    t.calls[2].reject(Object.assign(new Error('i'), { code: 'QUICK_INCOMPLETE' }));
    await codeOf(c);
    expect(lane.stats()).toMatchObject({ demuxLost: 2, unattributed: 1, incomplete: 1, failed: 3, demux: false });
  });
});

describe('connect / forget / close / idleCheck / reset', () => {
  it('connect(cfg) clamps and forwards {privateMode, agentId, chatUrl}, then reloads the template', async () => {
    const { lane, t } = setup();
    const r = await lane.connect({ privateMode: false, agentId: 'ag-1', chatUrl: 'https://us-west-2.quicksight.aws.amazon.com/sn/c', extra: 1 });
    expect(r).toEqual({ ok: true, threadMode: 'fresh' });
    expect(t.connect).toHaveBeenCalledWith({ privateMode: false, agentId: 'ag-1', chatUrl: 'https://us-west-2.quicksight.aws.amazon.com/sn/c' });
    expect(t.reloadTemplate).toHaveBeenCalled();
    await lane.connect({ agentId: 'bad agent!', chatUrl: 'http://x' });
    expect(t.connect).toHaveBeenLastCalledWith({ privateMode: true, agentId: '', chatUrl: '' });
  });

  it('a failed connect returns the transport result without reloading', async () => {
    const { lane, t } = setup();
    t.connect.mockResolvedValueOnce({ ok: false, code: 'QUICK_PROBE_NO_REPLY' });
    expect(await lane.connect({})).toEqual({ ok: false, code: 'QUICK_PROBE_NO_REPLY' });
    expect(t.reloadTemplate).not.toHaveBeenCalled();
  });

  it('forget sets not-configured on ok and passes QUICK_CONNECTING through', async () => {
    const { lane, t } = setup();
    t.forget.mockResolvedValueOnce({ ok: false, code: 'QUICK_CONNECTING' });
    expect(await lane.forget()).toEqual({ ok: false, code: 'QUICK_CONNECTING' });
    t.tpl = false;
    expect(await lane.forget()).toEqual({ ok: true });
    expect(lane.stats().state).toBe('not-configured');
  });

  it('close forwards to the transport; load counts active + queued', async () => {
    const { lane, t } = setup();
    lane.configure({ concurrency: 1 });
    lane.ask('a'); lane.ask('b');
    await flush();
    expect(lane.load()).toBe(2);
    lane.close();
    expect(t.close).toHaveBeenCalled();
  });

  it('idleCheck on a fresh lane never calls transportFactory; once created it forwards', () => {
    const { lane, t, transportFactory } = setup();
    lane.idleCheck();
    lane.close();
    expect(transportFactory).not.toHaveBeenCalled();
    lane.stats();
    expect(transportFactory).toHaveBeenCalledTimes(1);
    lane.idleCheck();
    expect(t.idleCheck).toHaveBeenCalledTimes(1);
    lane.available(); lane.availabilityCode(); lane.stats();
    expect(transportFactory).toHaveBeenCalledTimes(1);
  });

  it('idle state when the window is closed and keepWarm is false', () => {
    const { lane } = setup({ ready: false });
    expect(lane.stats().state).toBe('idle');
    const b = setup({ ready: false, keepWarm: () => true });
    expect(b.lane.stats().state).toBe('warming');
  });

  it('reset clears queue, counters and state', async () => {
    const { lane } = setup();
    lane.markState('down');
    await codeOf(lane.ask(' '));
    lane.reset();
    expect(lane.stats()).toMatchObject({ state: 'up', calls: 0, failed: 0, queued: 0 });
  });
});

describe('real transport behind a fake electron (no template)', () => {
  it('stats() and available() construct no BrowserWindow and never call credentials.get', () => {
    const BrowserWindow = vi.fn(function () { throw new Error('must not construct'); });
    const electron = { app: { isReady: () => true, whenReady: async () => {} }, BrowserWindow, session: { defaultSession: {} } };
    const credentials = { list: vi.fn(() => []), get: vi.fn(), set: vi.fn(), delete: vi.fn() };
    const injectCookies = vi.fn();
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const lane = createQuickLane({
      logger,
      transportFactory: () => createQuickTransport({ electron, credentials, injectCookies, logger }),
    });
    expect(lane.stats()).toMatchObject({ state: 'not-configured', configured: false });
    expect(lane.available()).toBe(false);
    expect(lane.availabilityCode()).toBe('QUICK_NOT_CONFIGURED');
    lane.warm();
    lane.idleCheck();
    expect(BrowserWindow).not.toHaveBeenCalled();
    expect(credentials.get).not.toHaveBeenCalled();
    expect(injectCookies).not.toHaveBeenCalled();
  });
});
