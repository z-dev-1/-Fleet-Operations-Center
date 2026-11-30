// tests/quick-bridge.test.js
// Page-side Quick bridge (src/quick/bridge.js installBridge, design 2.8) against a
// fake window: fake WebSocket class, fake crypto.randomUUID, vitest fake timers.
// No Electron, no network.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { installBridge, makeCodec, encodeFrame, decodeFrames } = require('../src/quick/bridge');
const { makeTemplateLib } = require('../src/quick/template');

const WSID = 'WSID_77aa_secret';
const TOKEN = 'MBTC_TOKEN_e9f1';
const CHAT_URL = 'wss://us-east-1.quicksight.aws.amazon.com/ChatBidirectionalStream?workingSessionId=' + WSID + '&mbtc=' + TOKEN;
const NAME = '__qb_test';

function makeWin() {
  let n = 0;
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      this.listeners = { message: [], close: [] };
    }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    send(d) { this.sent.push(d); }
    emit(bytes) { for (const fn of this.listeners.message) fn({ data: bytes }); }
    close() { this.readyState = 3; for (const fn of this.listeners.close) fn({}); }
  }
  FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
  return {
    FakeWS,
    WebSocket: FakeWS,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t),
    get Date() { return Date; },
    crypto: { randomUUID: () => String(++n).padStart(8, '0') + '-0000-4000-8000-000000000000' },
  };
}

function tpl(threadMode = 'fresh', extra = {}) {
  return {
    v: 1, capturedAt: '2026-11-01T00:00:00.000Z', threadKey: 'thread_id', threadMode, probedWith: null,
    sessionKeys: ['sid'],
    toggles: { privateMode: 'private_mode', webSearch: 'web_search', actions: null, agentId: 'agent_id' },
    keys: ['thread_id', 'sid', 'private_mode', 'web_search', 'agent_id', 'had_physical_input'],
    payload: { thread_id: 'CAPTURED', sid: '', private_mode: false, web_search: true, agent_id: '', had_physical_input: true, ...extra },
  };
}

function setup({ seed = false, threadMode = 'fresh', template = true } = {}) {
  const win = makeWin();
  installBridge(win, { name: NAME, maxActive: 2, seed }, makeTemplateLib(), makeCodec());
  const ws = new win.WebSocket(CHAT_URL);
  const b = win[NAME];
  if (template) b.setTemplate(tpl(threadMode));
  return { win, ws, b };
}

const ev = (type, inner = {}) => encodeFrame({ type, payload: inner });
const sentPayload = (ws, i = ws.sent.length - 1) => decodeFrames(ws.sent[i]).frames[0].payload.payload;
const tick = (ms) => vi.advanceTimersByTimeAsync(ms);
function track(p) { const box = { r: undefined }; p.then((r) => { box.r = r; }); return box; }
function startAsk(ctx, id, opts = {}) {
  const box = track(ctx.b.ask({ id, text: 'question ' + id, privateMode: true, agentId: '', timeoutMs: 120000, ...opts }));
  const frame = sentPayload(ctx.ws);
  return { box, frame, p: frame.payload };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('socket capture', () => {
  it('captures chat sockets at construction, reads workingSessionId, ignores other sockets', () => {
    const win = makeWin();
    installBridge(win, { name: NAME, maxActive: 2 }, makeTemplateLib(), makeCodec());
    const b = win[NAME];
    expect(win.WebSocket).not.toBe(win.FakeWS);
    expect(win.WebSocket.OPEN).toBe(1);
    const other = new win.WebSocket('wss://example.com/other');
    expect(other).toBeInstanceOf(win.FakeWS);
    expect(b.state().socket).toBe('none');
    const ws = new win.WebSocket(CHAT_URL);
    expect(b.state().socket).toBe('open');
    b.setTemplate(tpl());
    b.ask({ id: 'A', text: 'q' });
    expect(other.sent).toHaveLength(0);
    expect(sentPayload(ws).payload.sid).toBe(WSID);
  });

  it('newest chat socket wins', () => {
    const ctx = setup();
    const ws2 = new ctx.win.WebSocket(CHAT_URL.replace(WSID, 'WSID_second'));
    ctx.b.ask({ id: 'A', text: 'q' });
    expect(ctx.ws.sent).toHaveLength(0);
    expect(ws2.sent).toHaveLength(1);
    expect(sentPayload(ws2).payload.sid).toBe('WSID_second');
  });
});

describe('ask frame encoding (AC13)', () => {
  it('sends a user_message with fresh ids, sessionKeys from the socket and had_physical_input false', () => {
    const ctx = setup();
    const a = startAsk(ctx, 'A');
    expect(a.frame.type).toBe('user_message');
    expect(a.p.had_physical_input).toBe(false);
    expect(a.p.sid).toBe(WSID);
    expect(a.p.text).toBe('question A');
    expect(a.p.private_mode).toBe(true);
    expect(a.p.web_search).toBe(false);
    expect(a.p.message_id).toMatch(/^msg-/);
    expect(a.p.thread_id).not.toBe('CAPTURED');
    const b2 = startAsk(ctx, 'B');
    expect(b2.p.traceId).not.toBe(a.p.traceId);
    expect(b2.p.message_id).not.toBe(a.p.message_id);
    expect(b2.p.thread_id).not.toBe(a.p.thread_id);
  });

  it('thread field follows threadMode', () => {
    expect(startAsk(setup({ threadMode: 'omit' }), 'A').p).not.toHaveProperty('thread_id');
    expect(startAsk(setup({ threadMode: 'template' }), 'A').p.thread_id).toBe('CAPTURED');
  });
});

describe('demux', () => {
  it('two concurrent asks with interleaved id-bearing frames each get their own text', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    const B = startAsk(ctx, 'B');
    ctx.ws.emit(ev('message_start', { traceId: A.p.traceId, message_id: 'srvA' }));
    ctx.ws.emit(ev('message_start', { traceId: B.p.traceId, message_id: 'srvB' }));
    ctx.ws.emit(ev('text_delta', { message_id: 'srvA', delta: 'a1' }));
    ctx.ws.emit(ev('text_delta', { message_id: 'srvB', delta: 'b1' }));
    ctx.ws.emit(ev('text_delta', { message_id: 'srvA', delta: 'a2' }));
    ctx.ws.emit(ev('message_complete', { message_id: 'srvA' }));
    ctx.ws.emit(ev('message_complete', { message_id: 'srvB' }));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: true, text: 'a1a2', demux: true, segments: 1 });
    expect(B.box.r).toMatchObject({ ok: true, text: 'b1', demux: true, segments: 1 });
  });

  it('template mode: the shared thread value is never used to match or learned', async () => {
    const ctx = setup({ threadMode: 'template' });
    const A = startAsk(ctx, 'A');
    const B = startAsk(ctx, 'B');
    ctx.ws.emit(ev('message_start', { thread_id: 'CAPTURED', message_id: A.p.message_id }));
    ctx.ws.emit(ev('message_start', { thread_id: 'CAPTURED', message_id: B.p.message_id }));
    ctx.ws.emit(ev('text_delta', { thread_id: 'CAPTURED', message_id: A.p.message_id, delta: 'A!' }));
    ctx.ws.emit(ev('text_delta', { thread_id: 'CAPTURED', message_id: B.p.message_id, delta: 'B!' }));
    ctx.ws.emit(ev('message_complete', { message_id: A.p.message_id }));
    ctx.ws.emit(ev('message_complete', { message_id: B.p.message_id }));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: true, text: 'A!' });
    expect(B.box.r).toMatchObject({ ok: true, text: 'B!' });
    expect(ctx.b.state().demux).toBe(true);
  });

  it('template mode: a content frame with only the thread value is id-less', async () => {
    const two = setup({ threadMode: 'template' });
    const A = startAsk(two, 'A');
    const B = startAsk(two, 'B');
    two.ws.emit(ev('text_delta', { thread_id: 'CAPTURED', delta: 'x' }));
    await tick(0);
    expect(A.box.r.code).toBe('QUICK_DEMUX_LOST');
    expect(B.box.r.code).toBe('QUICK_DEMUX_LOST');

    const one = setup({ threadMode: 'template' });
    const C = startAsk(one, 'C');
    one.ws.emit(ev('text_delta', { thread_id: 'CAPTURED', delta: 'only' }));
    one.ws.emit(ev('message_complete', { thread_id: 'CAPTURED' }));
    await tick(1500);
    expect(C.box.r).toMatchObject({ ok: true, text: 'only' });
  });

  it('fresh mode: each ask matches frames keyed only by its own thread UUID', async () => {
    const ctx = setup({ threadMode: 'fresh' });
    const A = startAsk(ctx, 'A');
    const B = startAsk(ctx, 'B');
    ctx.ws.emit(ev('text_delta', { thread_id: B.p.thread_id, delta: 'bee' }));
    ctx.ws.emit(ev('text_delta', { thread_id: A.p.thread_id, delta: 'ay' }));
    ctx.ws.emit(ev('message_complete', { thread_id: A.p.thread_id }));
    ctx.ws.emit(ev('message_complete', { thread_id: B.p.thread_id }));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: true, text: 'ay' });
    expect(B.box.r).toMatchObject({ ok: true, text: 'bee' });
  });

  it('a template with demux:false lowers demux; a template without the key never raises it', async () => {
    const ctx = setup();
    expect(ctx.b.state().demux).toBe(true);
    expect(ctx.b.setTemplate({ ...tpl('fresh'), demux: false })).toBe(true);
    expect(ctx.b.state().demux).toBe(false);
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('text_delta', { delta: 'one' }));
    ctx.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: true, text: 'one', demux: false });
    ctx.b.setTemplate(tpl('fresh'));
    expect(ctx.b.state().demux).toBe(false);
    const fresh = setup();
    fresh.b.setTemplate({ ...tpl('fresh'), demux: true });
    expect(fresh.b.state().demux).toBe(true);
  });

  it('learns server ids from message_start', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    const B = startAsk(ctx, 'B');
    ctx.ws.emit(ev('message_start', { traceId: A.p.traceId, message_id: 'srv-A' }));
    ctx.ws.emit(ev('message_start', { traceId: B.p.traceId, message_id: 'srv-B' }));
    ctx.ws.emit(ev('text_delta', { message_id: 'srv-B', delta: 'b' }));
    ctx.ws.emit(ev('text_delta', { message_id: 'srv-A', delta: 'a' }));
    ctx.ws.emit(ev('message_complete', { message_id: 'srv-A' }));
    ctx.ws.emit(ev('message_complete', { message_id: 'srv-B' }));
    await tick(1500);
    expect(A.box.r.text).toBe('a');
    expect(B.box.r.text).toBe('b');
  });

  for (const type of ['message_start', 'text_delta', 'text_complete', 'message_complete']) {
    it('AC23: unattributed ' + type + ' with 2 active asks rejects both QUICK_DEMUX_LOST', async () => {
      const ctx = setup();
      const A = startAsk(ctx, 'A');
      const B = startAsk(ctx, 'B');
      ctx.ws.emit(ev('message_start', { traceId: A.p.traceId }));
      ctx.ws.emit(ev('text_delta', { traceId: A.p.traceId, delta: 'partial' }));
      ctx.ws.emit(ev(type, { message_id: 'unknown-id', delta: 'zzz' }));
      await tick(0);
      for (const r of [A.box.r, B.box.r]) {
        expect(r).toMatchObject({ ok: false, code: 'QUICK_DEMUX_LOST', demux: false });
        expect(r).not.toHaveProperty('text');
      }
      expect(ctx.b.state()).toMatchObject({ demux: false, unattributed: 1, active: 0 });
    });
  }

  it('one active ask takes unmatched frames', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('message_start', {}));
    ctx.ws.emit(ev('text_delta', { message_id: 'unrelated', delta: 'solo' }));
    ctx.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: true, text: 'solo' });
  });

  it('frames for a cancelled ask are dropped silently (tombstones)', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    const B = startAsk(ctx, 'B');
    ctx.ws.emit(ev('message_start', { traceId: A.p.traceId, message_id: 'srvA' }));
    expect(ctx.b.cancel('A')).toBe(true);
    await tick(0);
    expect(A.box.r).toMatchObject({ ok: false, code: 'ABORTED' });
    ctx.ws.emit(ev('text_delta', { message_id: 'srvA', delta: 'ghost' }));
    ctx.ws.emit(ev('text_delta', { traceId: B.p.traceId, delta: 'real' }));
    ctx.ws.emit(ev('message_complete', { traceId: B.p.traceId }));
    await tick(1500);
    expect(B.box.r).toMatchObject({ ok: true, text: 'real' });
    expect(ctx.b.state()).toMatchObject({ demux: true, unattributed: 0 });
  });

  it('quiet wait after a cancel with demux=false', async () => {
    const ctx = setup();
    startAsk(ctx, 'A'); startAsk(ctx, 'B');
    ctx.ws.emit(ev('text_delta', { delta: 'who?' }));
    await tick(0);
    expect(ctx.b.state().demux).toBe(false);
    startAsk(ctx, 'C');
    ctx.b.cancel('C');
    const sentBefore = ctx.ws.sent.length;
    const D = track(ctx.b.ask({ id: 'D', text: 'd' }));
    expect(ctx.ws.sent.length).toBe(sentBefore);
    await tick(1000);
    ctx.ws.emit(ev('text_delta', { delta: 'abandoned reply' })); // no ask active → pushes quiet 3 s
    await tick(2500);
    expect(ctx.ws.sent.length).toBe(sentBefore);
    await tick(600);
    expect(ctx.ws.sent.length).toBe(sentBefore + 1);
    expect(D.r).toBeUndefined();

    // Frames that never stop → QUICK_BUSY after 15 s.
    ctx.b.cancel('D');
    const E = track(ctx.b.ask({ id: 'E', text: 'e' }));
    for (let i = 0; i < 16; i++) { await tick(1000); ctx.ws.emit(ev('text_delta', { delta: 'more' })); }
    await tick(100);
    expect(E.r).toMatchObject({ ok: false, code: 'QUICK_BUSY' });
  });
});

describe('completion (AC24)', () => {
  it('message_complete resolves 1.5 s later, not at once', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('message_start', {}));
    ctx.ws.emit(ev('text_delta', { delta: 'hello' }));
    ctx.ws.emit(ev('message_complete', {}));
    await tick(1499);
    expect(A.box.r).toBeUndefined();
    await tick(1);
    expect(A.box.r).toMatchObject({ ok: true, text: 'hello', segments: 1, maxGapMs: 0, started: true, demux: true });
  });

  it('text_complete resolves after 3 s with the full-text field when longer', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('message_start', {}));
    ctx.ws.emit(ev('text_delta', { delta: 'ab' }));
    ctx.ws.emit(ev('text_complete', { text: 'abc' }));
    await tick(2999);
    expect(A.box.r).toBeUndefined();
    await tick(1);
    expect(A.box.r).toMatchObject({ ok: true, text: 'abc', segments: 1 });
  });

  it('Searching… then 42 with a 1 s gap resolves to the last segment', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    const id = { traceId: A.p.traceId };
    ctx.ws.emit(ev('message_start', id));
    ctx.ws.emit(ev('text_delta', { ...id, delta: 'Searching…' }));
    ctx.ws.emit(ev('message_complete', id));
    await tick(1000);
    ctx.ws.emit(ev('message_start', id));
    ctx.ws.emit(ev('text_delta', { ...id, delta: '42' }));
    ctx.ws.emit(ev('message_complete', id));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: true, text: '42', segments: 2 });
    expect(A.box.r.maxGapMs).toBeGreaterThanOrEqual(990);
    expect(A.box.r.maxGapMs).toBeLessThanOrEqual(1010);
  });

  it('known limit: a 2 s gap resolves to the status text and later frames are tombstoned', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    const id = { traceId: A.p.traceId };
    ctx.ws.emit(ev('message_start', id));
    ctx.ws.emit(ev('text_delta', { ...id, delta: 'Searching…' }));
    ctx.ws.emit(ev('message_complete', id));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: true, text: 'Searching…', segments: 1 });
    await tick(500);
    ctx.ws.emit(ev('message_start', id));
    ctx.ws.emit(ev('text_delta', { ...id, delta: '42' }));
    ctx.ws.emit(ev('message_complete', id));
    expect(ctx.b.state()).toMatchObject({ active: 0, demux: true, unattributed: 0 });
  });

  it('a stream with deltas and no message_start still opens a segment', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('text_delta', { delta: 'x' }));
    ctx.ws.emit(ev('text_delta', { delta: 'y' }));
    ctx.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: true, text: 'xy', segments: 1, started: false });
  });

  it('a text_delta 2 s after text_complete cancels the settle and opens a new segment', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('message_start', {}));
    ctx.ws.emit(ev('text_delta', { delta: 'first' }));
    ctx.ws.emit(ev('text_complete', {}));
    await tick(2000);
    ctx.ws.emit(ev('text_delta', { delta: 'second' }));
    ctx.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: true, text: 'second', segments: 2 });
  });

  it('30 s of silence after deltas → QUICK_INCOMPLETE with no text', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('message_start', {}));
    ctx.ws.emit(ev('text_delta', { delta: 'partial' }));
    await tick(29999);
    expect(A.box.r).toBeUndefined();
    await tick(1);
    expect(A.box.r).toMatchObject({ ok: false, code: 'QUICK_INCOMPLETE', started: true });
    expect(A.box.r).not.toHaveProperty('text');
  });

  it('text_complete, a delta 1 s later, then 30 s silence → QUICK_INCOMPLETE (no hang)', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('text_delta', { delta: 'a' }));
    ctx.ws.emit(ev('text_complete', {}));
    await tick(1000);
    ctx.ws.emit(ev('text_delta', { delta: 'b' }));
    await tick(29999);
    expect(A.box.r).toBeUndefined();
    await tick(1);
    expect(A.box.r).toMatchObject({ ok: false, code: 'QUICK_INCOMPLETE' });
  });

  it('silence while a settle timer is armed resolves when it fires', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('text_delta', { delta: 'done text' }));
    ctx.ws.emit(ev('text_complete', {}));
    await tick(40000);
    expect(A.box.r).toMatchObject({ ok: true, text: 'done text' });
  });

  it('empty text → QUICK_EMPTY', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('message_start', {}));
    ctx.ws.emit(ev('text_delta', { delta: '   ' }));
    ctx.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(A.box.r).toMatchObject({ ok: false, code: 'QUICK_EMPTY' });
  });
});

describe('non-content and error frames (AC30)', () => {
  it('an id-less session_update with 2 active asks changes nothing', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    const B = startAsk(ctx, 'B');
    const before = ctx.b.state();
    ctx.ws.emit(ev('session_update', {}));
    await tick(0);
    expect(A.box.r).toBeUndefined();
    expect(B.box.r).toBeUndefined();
    const after = ctx.b.state();
    expect(after).toMatchObject({ demux: true, unattributed: before.unattributed, active: 2 });
    expect(after.otherFrames).toBe(before.otherFrames + 1);
  });

  it('heartbeat_error is treated as a ping', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    const B = startAsk(ctx, 'B');
    ctx.ws.emit(ev('heartbeat_error', {}));
    await tick(0);
    expect(A.box.r).toBeUndefined();
    expect(B.box.r).toBeUndefined();
    expect(ctx.b.state().demux).toBe(true);
  });

  it('id-less status frames do not extend a single ask’s silence window', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('text_delta', { delta: 'partial' }));
    for (let i = 0; i < 2; i++) { await tick(10000); ctx.ws.emit(ev('status', {})); }
    await tick(9999);
    expect(A.box.r).toBeUndefined();
    await tick(1);
    expect(A.box.r).toMatchObject({ ok: false, code: 'QUICK_INCOMPLETE' });
  });

  it('an id-less error frame with 2 active asks rejects both, demux stays true', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    const B = startAsk(ctx, 'B');
    ctx.ws.emit(ev('error', { code: 'InternalFailure' }));
    await tick(0);
    expect(A.box.r).toMatchObject({ ok: false, code: 'QUICK_SERVER_ERROR', demux: true });
    expect(B.box.r).toMatchObject({ ok: false, code: 'QUICK_SERVER_ERROR', demux: true });

    const t = setup();
    const C = startAsk(t, 'C');
    const D = startAsk(t, 'D');
    t.ws.emit(ev('throttling_exception', {}));
    await tick(0);
    expect(C.box.r).toMatchObject({ ok: false, code: 'QUICK_THROTTLED', demux: true });
    expect(D.box.r).toMatchObject({ ok: false, code: 'QUICK_THROTTLED', demux: true });
    expect(t.b.state().demux).toBe(true);
  });

  it('error and throttle frames for a single ask', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('message_start', {}));
    ctx.ws.emit(ev('error', { code: 'InternalFailure' }));
    await tick(0);
    expect(A.box.r).toMatchObject({ ok: false, code: 'QUICK_SERVER_ERROR', started: true });

    const B = startAsk(ctx, 'B');
    ctx.ws.emit(ev('error', { code: 'RateLimitExceeded' }));
    await tick(0);
    expect(B.box.r).toMatchObject({ ok: false, code: 'QUICK_THROTTLED', started: false });
  });
});

describe('timeouts, caps and lifecycle', () => {
  it('QUICK_NO_RESPONSE at 45 s with started:false', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    await tick(44999);
    expect(A.box.r).toBeUndefined();
    await tick(1);
    expect(A.box.r).toMatchObject({ ok: false, code: 'QUICK_NO_RESPONSE', started: false, segments: 0, maxGapMs: 0, demux: true });
  });

  it('QUICK_RESPONSE_CAP past 200,000 chars', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('text_delta', { delta: 'x'.repeat(150000) }));
    ctx.ws.emit(ev('text_delta', { delta: 'x'.repeat(50001) }));
    await tick(0);
    expect(A.box.r).toMatchObject({ ok: false, code: 'QUICK_RESPONSE_CAP' });
  });

  it('socket close mid-ask → QUICK_SOCKET_DOWN; asks with no socket or template fail fast', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('text_delta', { delta: 'x' }));
    ctx.ws.close();
    await tick(0);
    expect(A.box.r).toMatchObject({ ok: false, code: 'QUICK_SOCKET_DOWN' });
    expect(ctx.b.state().socket).toBe('closed');
    expect(await ctx.b.ask({ id: 'B', text: 'q' })).toMatchObject({ ok: false, code: 'QUICK_SOCKET_DOWN' });

    const nt = setup({ template: false });
    expect(await nt.b.ask({ id: 'C', text: 'q' })).toMatchObject({ ok: false, code: 'QUICK_NOT_CONFIGURED' });
  });

  it('cancel resolves ABORTED and frees the slot', async () => {
    const ctx = setup();
    const A = startAsk(ctx, 'A');
    expect(ctx.b.cancel('A')).toBe(true);
    await tick(0);
    expect(A.box.r).toMatchObject({ ok: false, code: 'ABORTED' });
    expect(ctx.b.state().active).toBe(0);
    expect(ctx.b.cancel('nope')).toBe(false);
  });

  it('QUICK_BUSY at the third concurrent ask', async () => {
    const ctx = setup();
    startAsk(ctx, 'A'); startAsk(ctx, 'B');
    const r = await ctx.b.ask({ id: 'C', text: 'q' });
    expect(r).toMatchObject({ ok: false, code: 'QUICK_BUSY' });
    expect(ctx.ws.sent).toHaveLength(2);
  });
});

describe('property protection', () => {
  it('the bridge property cannot be replaced or deleted and is frozen', () => {
    const ctx = setup();
    const orig = ctx.win[NAME];
    expect(() => { ctx.win[NAME] = {}; }).toThrow(TypeError);
    expect(() => { delete ctx.win[NAME]; }).toThrow(TypeError);
    expect(ctx.win[NAME]).toBe(orig);
    expect(Object.isFrozen(orig)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(ctx.win, NAME)).toMatchObject({ writable: false, configurable: false, enumerable: false });
    installBridge(ctx.win, { name: NAME, maxActive: 2 }, makeTemplateLib(), makeCodec());
    expect(ctx.win[NAME]).toBe(orig);
  });
});

describe('secrets never leave the page (AC16, NFR1)', () => {
  it('state() has no URL and no long string; curWsid appears in no return value', async () => {
    const ctx = setup();
    const outs = [];
    const A = startAsk(ctx, 'A');
    outs.push(ctx.b.state());
    ctx.ws.emit(ev('text_delta', { delta: 'ok' }));
    ctx.ws.emit(ev('message_complete', {}));
    await tick(1500);
    outs.push(A.box.r, ctx.b.state(), ctx.b.captured());
    const P = track(ctx.b.askProbe({ text: 'Reply with exactly PONG', capturedThread: 'CAPTURED', threadMode: 'fresh', timeoutMs: 60000 }));
    await tick(45000);
    outs.push(P.r);
    for (const st of [outs[0], outs[2]]) {
      for (const v of Object.values(st)) {
        if (typeof v === 'string') {
          expect(v.length).toBeLessThanOrEqual(40);
          expect(v).not.toMatch(/:\/\//);
        }
      }
    }
    const all = JSON.stringify(outs);
    expect(all).not.toContain(WSID);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('ChatBidirectionalStream');
  });

  it('seed captured() returns sessionKeys without the wsid or csrf value; send passes through', () => {
    const ctx = setup({ seed: true, template: false });
    expect(ctx.b.captured()).toBeNull();
    const frame = encodeFrame({
      type: 'user_message',
      payload: { text: 'hi', traceId: 't', thread_id: 'T1', workingSessionId: WSID, csrf_token: 'CSRF_VAL_123', nested: { sid: WSID } },
    });
    ctx.ws.send(frame);
    expect(ctx.ws.sent[0]).toBe(frame);
    const cap = ctx.b.captured();
    expect(cap.sessionKeys).toEqual(['workingSessionId']);
    const s = JSON.stringify(cap);
    expect(s).not.toContain(WSID);
    expect(s).not.toContain('CSRF_VAL_123');
    expect(cap.payload).toEqual({ thread_id: 'T1', workingSessionId: '', nested: { sid: '' } });
  });

  it('captured() is null on a non-seed bridge', () => {
    const ctx = setup();
    ctx.ws.send(encodeFrame({ type: 'user_message', payload: { a: 1 } }));
    expect(ctx.b.captured()).toBeNull();
  });
});

describe('askProbe', () => {
  const probe = (ctx, over = {}) => track(ctx.b.askProbe({
    text: 'Reply with exactly PONG', capturedThread: 'CAPTURED', threadMode: 'fresh', privateMode: true, agentId: 'ag-1', timeoutMs: 60000, ...over,
  }));

  for (const mode of ['fresh', 'omit', 'template']) {
    it('AC31 probe parity: ask and askProbe frames match except per-message fields and thread (' + mode + ')', () => {
      const ctx = setup({ threadMode: mode });
      ctx.b.ask({ id: 'A', text: 'prod', privateMode: true, agentId: 'ag-1' });
      const prod = sentPayload(ctx.ws).payload;
      probe(ctx, { threadMode: mode });
      const pr = sentPayload(ctx.ws).payload;
      for (const o of [prod, pr]) { delete o.text; delete o.traceId; delete o.message_id; delete o.thread_id; }
      expect(pr).toEqual(prod);
      expect(pr.agent_id).toBe('ag-1');
      expect(pr.had_physical_input).toBe(false);
    });
  }

  it('returns otherTypes for ignored frame types and no reply text', async () => {
    const ctx = setup();
    const P = probe(ctx);
    ctx.ws.emit(ev('session_update', {}));
    ctx.ws.emit(ev('status', {}));
    ctx.ws.emit(ev('ping', {}));
    ctx.ws.emit(ev('message_start', {}));
    ctx.ws.emit(ev('text_delta', { delta: 'PONG' }));
    ctx.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(P.r.ok).toBe(true);
    expect(P.r.otherTypes.sort()).toEqual(['session_update', 'status']);
    expect(P.r.types).toEqual(['messagestart', 'textdelta', 'messagecomplete']);
    expect(P.r).not.toHaveProperty('text');
    expect(JSON.stringify(P.r)).not.toContain('PONG');
  });

  it('threadChanged true when the reply thread differs, false when it is the captured value', async () => {
    const a = setup();
    const P1 = probe(a);
    a.ws.emit(ev('message_start', { thread_id: 'NEW-THREAD' }));
    a.ws.emit(ev('text_delta', { delta: 'PONG' }));
    a.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(P1.r).toMatchObject({ ok: true, threadSeen: true, threadChanged: true });

    const b = setup();
    const P2 = probe(b, { threadMode: 'template' });
    b.ws.emit(ev('message_start', { thread_id: 'CAPTURED' }));
    b.ws.emit(ev('text_delta', { delta: 'PONG' }));
    b.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(P2.r).toMatchObject({ ok: true, threadSeen: true, threadChanged: false });

    const c = setup();
    const P3 = probe(c);
    c.ws.emit(ev('text_delta', { delta: 'PONG' }));
    c.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(P3.r).toMatchObject({ ok: true, threadSeen: false, threadChanged: false, titleGenerated: false, idMatched: false });
  });

  it('real-log transcript: id-less frames plus title_generated → titleGenerated, no thread, no id match', async () => {
    const ctx = setup();
    const P = probe(ctx);
    ctx.ws.emit(ev('runs_updated', {}));
    ctx.ws.emit(ev('message_start', {}));
    ctx.ws.emit(ev('text_delta', { delta: 'PONG' }));
    ctx.ws.emit(ev('title_generated', { title: 't' }));
    ctx.ws.emit(ev('text_complete', {}));
    ctx.ws.emit(ev('message_complete', {}));
    ctx.ws.emit(ev('turn_usage', {}));
    await tick(1500);
    expect(P.r).toMatchObject({
      ok: true, started: true, sawDelta: true, threadSeen: false, threadChanged: false, titleGenerated: true, idMatched: false,
    });
    expect(P.r.otherTypes).toEqual(expect.arrayContaining(['title_generated', 'runs_updated', 'turn_usage']));
    expect(P.r.types).toEqual(['messagestart', 'textdelta', 'textcomplete', 'messagecomplete']);
  });

  it('title_generated carrying a thread id feeds threadSeen / threadChanged', async () => {
    const a = setup();
    const P1 = probe(a);
    a.ws.emit(ev('text_delta', { delta: 'PONG' }));
    a.ws.emit(ev('title_generated', { thread_id: 'NEW-T' }));
    a.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(P1.r).toMatchObject({ ok: true, threadSeen: true, threadChanged: true, titleGenerated: true });

    const b = setup({ threadMode: 'template' });
    const P2 = probe(b, { threadMode: 'template' });
    b.ws.emit(ev('text_delta', { delta: 'PONG' }));
    b.ws.emit(ev('title_generated', { thread_id: 'CAPTURED' }));
    b.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(P2.r).toMatchObject({ ok: true, threadSeen: true, threadChanged: false, titleGenerated: true });
  });

  it('content frames carrying the probe traceId → idMatched', async () => {
    const ctx = setup();
    const P = probe(ctx);
    const traceId = sentPayload(ctx.ws).payload.traceId;
    ctx.ws.emit(ev('message_start', { traceId }));
    ctx.ws.emit(ev('text_delta', { traceId, delta: 'PONG' }));
    ctx.ws.emit(ev('message_complete', { traceId }));
    await tick(1500);
    expect(P.r).toMatchObject({ ok: true, idMatched: true, titleGenerated: false });
  });

  it('title_generated while a probe and a production ask are both active is not credited', async () => {
    const ctx = setup();
    const P = probe(ctx);
    const probeTrace = sentPayload(ctx.ws).payload.traceId;
    const A = startAsk(ctx, 'A');
    ctx.ws.emit(ev('title_generated', { title: 't' }));
    ctx.ws.emit(ev('text_delta', { traceId: probeTrace, delta: 'PONG' }));
    ctx.ws.emit(ev('message_complete', { traceId: probeTrace }));
    ctx.ws.emit(ev('text_delta', { traceId: A.p.traceId, delta: 'prod' }));
    ctx.ws.emit(ev('message_complete', { traceId: A.p.traceId }));
    await tick(1500);
    expect(P.r).toMatchObject({ ok: true, titleGenerated: false, idMatched: true });
    expect(A.box.r).toMatchObject({ ok: true, text: 'prod' });
  });

  it('started / sawDelta matrix', async () => {
    const none = setup();
    const P0 = probe(none);
    await tick(45000);
    expect(P0.r).toMatchObject({ ok: false, code: 'QUICK_NO_RESPONSE', started: false, sawDelta: false });

    const startOnly = setup();
    const P1 = probe(startOnly);
    startOnly.ws.emit(ev('message_start', {}));
    await tick(30000);
    expect(P1.r).toMatchObject({ ok: false, code: 'QUICK_INCOMPLETE', started: true, sawDelta: false });

    const deltas = setup();
    const P2 = probe(deltas);
    deltas.ws.emit(ev('text_delta', { delta: 'PO' }));
    deltas.ws.emit(ev('text_delta', { delta: 'NG' }));
    await tick(30000);
    expect(P2.r).toMatchObject({ ok: false, code: 'QUICK_INCOMPLETE', started: false, sawDelta: true });

    const done = setup();
    const P3 = probe(done);
    done.ws.emit(ev('message_start', {}));
    done.ws.emit(ev('text_delta', { delta: 'PONG' }));
    done.ws.emit(ev('message_complete', {}));
    await tick(1500);
    expect(P3.r).toMatchObject({ ok: true, started: true, sawDelta: true, segments: 1 });
  });
});
