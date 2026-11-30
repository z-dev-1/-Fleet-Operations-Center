// tests/fleet-brain-reliability.test.js — fleet-brain detach grace (abort frees
// the single queue by retiring the socket), 90 s response timeout, socket
// identity guard, and the background recovery probe after WS give-up.
// Fake sockets / probe / supervisor only: no real sockets, no real Orcha.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'fb-reliability-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const paths = require('../src/config/paths');
paths.setDataDir(tmpDir);
const WebSocket = require('ws');
const fleetBrain = require('../src/orcha/fleet-brain');
const T = fleetBrain.__test__;

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const fakeWs = () => ({ readyState: WebSocket.OPEN, send: vi.fn(), terminate: vi.fn() });
const sentMessages = (ws) => ws.send.mock.calls.map((c) => JSON.parse(c[0]));
const sentPrompts = (ws) => sentMessages(ws).filter((m) => m.type === 'send_message').map((m) => m.message);

// EventEmitter socket for connect(): starts CONNECTING; mode 'fail' emits
// error then close on a microtask, mode 'manual' waits for the test.
function makeSock(mode) {
  const s = new EventEmitter();
  s.readyState = WebSocket.CONNECTING;
  s.send = vi.fn();
  s.close = vi.fn(() => { s.readyState = WebSocket.CLOSED; });
  s.terminate = vi.fn(() => { s.readyState = WebSocket.CLOSED; });
  s.open = () => { s.readyState = WebSocket.OPEN; s.emit('open'); };
  s.msg = (m) => s.emit('message', JSON.stringify(m));
  s.shut = () => { s.readyState = WebSocket.CLOSED; s.emit('close'); };
  if (mode === 'fail') {
    queueMicrotask(() => {
      s.readyState = WebSocket.CLOSED;
      s.emit('error', new Error('ECONNREFUSED'));
      s.emit('close');
    });
  }
  return s;
}

let ensure;
beforeEach(() => {
  vi.useFakeTimers();
  ensure = vi.fn();
  T.setEnsureLocalOrcha(ensure); // never the real supervisor
  T.setWsFactory(() => { throw new Error('unexpected real socket'); });
});
afterEach(() => {
  T.reset();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('fleet-brain: detached request releases the queue after a grace', () => {
  it('abort of the active request frees the queue after the grace', async () => {
    const ws = fakeWs();
    T.setSocket(ws);
    const ac = new AbortController();
    const a = fleetBrain.ask('A', { requestId: 'A', signal: ac.signal, detachActiveOnAbort: true });
    a.catch(() => {});
    const b = fleetBrain.ask('B', { requestId: 'B' });
    expect(sentPrompts(ws)).toEqual(['A']);
    ac.abort();
    await expect(a).rejects.toThrow('Aborted by caller');
    expect(T.state().activeId).toBe('A');
    vi.advanceTimersByTime(T.constants.DETACH_GRACE_MS - 1);
    expect(ws.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    expect(T.state().activeId).toBe(null);
    expect(T.state().queueLength).toBe(1);
    expect(sentPrompts(ws)).toEqual(['A']);
    const ws2 = fakeWs();
    T.setSocket(ws2);
    T.handleMessage({ type: 'session_loaded' });
    expect(sentPrompts(ws2)).toEqual(['B']);
    T.handleMessage({ type: 'text_delta', delta: 'B-text' });
    T.handleMessage({ type: 'message_complete' });
    expect(await b).toBe('B-text');
  });

  it('a late reply within the grace is discarded and does not release early', async () => {
    const ws = fakeWs();
    T.setSocket(ws);
    const ac = new AbortController();
    const a = fleetBrain.ask('A', { requestId: 'A', signal: ac.signal, detachActiveOnAbort: true });
    a.catch(() => {});
    const b = fleetBrain.ask('B', { requestId: 'B' });
    b.catch(() => {});
    ac.abort();
    await expect(a).rejects.toThrow('Aborted by caller');
    vi.advanceTimersByTime(5000);
    T.handleMessage({ type: 'text_delta', delta: 'A-late' });
    T.handleMessage({ type: 'message_complete' });
    expect(sentPrompts(ws)).toEqual(['A', 'B']);
    expect(T.state().activeId).toBe('B');
    vi.advanceTimersByTime(20000);
    expect(ws.terminate).not.toHaveBeenCalled();
  });

  it('response timeout is 90 s', async () => {
    expect(T.constants.TIMEOUT_MS).toBe(90000);
    const ws = fakeWs();
    T.setSocket(ws);
    let settled = false;
    const a = fleetBrain.ask('A', { requestId: 'A' });
    a.then(() => { settled = true; }, () => { settled = true; });
    vi.advanceTimersByTime(89999);
    await flush();
    expect(settled).toBe(false);
    vi.advanceTimersByTime(1);
    await expect(a).rejects.toThrow('Response timeout');
    expect(ws.terminate).toHaveBeenCalledTimes(1);
  });
});

describe('fleet-brain: reconnect after give-up', () => {
  let factory;
  let mode;
  let sockets;
  beforeEach(() => {
    mode = 'fail';
    sockets = [];
    factory = vi.fn(() => { const s = makeSock(mode); sockets.push(s); return s; });
    T.setWsFactory(factory);
    fs.writeFileSync(paths.P.chatSessionId, 'ct_saved_session');
  });

  async function giveUp() {
    fleetBrain.init();
    for (let i = 0; i < 300 && !fleetBrain.getStatus().wsGaveUp; i++) await vi.advanceTimersByTimeAsync(1000);
    expect(fleetBrain.getStatus().wsGaveUp).toBe(true);
  }

  it('gives up after 6 failures, then probes and switches back', async () => {
    const local = vi.fn(() => Promise.resolve('local-x'));
    fleetBrain.setLocalAskFn(local);
    await giveUp();
    expect(factory).toHaveBeenCalledTimes(6);
    expect(await fleetBrain.ask('x')).toBe('local-x');

    const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    T.setProbe(probe);
    ensure.mockClear();
    await vi.advanceTimersByTimeAsync(60000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(fleetBrain.getStatus().wsGaveUp).toBe(true);
    expect(ensure).toHaveBeenCalled();

    mode = 'manual';
    await vi.advanceTimersByTimeAsync(90000);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(fleetBrain.getStatus().wsGaveUp).toBe(false);
    expect(factory).toHaveBeenCalledTimes(7);
    const s = sockets[6];
    s.open();
    s.msg({ type: 'connected' });
    expect(sentMessages(s)[0]).toMatchObject({ type: 'load_session', session_id: 'ct_saved_session' });
    s.msg({ type: 'session_loaded', session_id: 'ct_saved_session' });

    local.mockClear();
    const y = fleetBrain.ask('y', { requestId: 'y' });
    expect(sentPrompts(s)).toEqual(['y']);
    expect(local).not.toHaveBeenCalled();
    expect(fleetBrain.getStatus().localMode).toBe(false);
    s.msg({ type: 'text_delta', delta: 'orcha-y' });
    s.msg({ type: 'message_complete' });
    expect(await y).toBe('orcha-y');
  });

  it('probe backoff 60 -> 90 -> 120 -> 120 s, no 15-min one-shot', async () => {
    await giveUp();
    const probe = vi.fn().mockResolvedValue(false);
    T.setProbe(probe);
    await vi.advanceTimersByTimeAsync(60000);
    expect(probe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(90000);
    expect(probe).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(120000);
    expect(probe).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(120000);
    expect(probe).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(fleetBrain.getStatus().wsGaveUp).toBe(true);
    expect(factory).toHaveBeenCalledTimes(6); // nothing but the probe ran
  });

  it('probe stops once recovered', async () => {
    await giveUp();
    const probe = vi.fn().mockResolvedValue(true);
    T.setProbe(probe);
    mode = 'manual';
    expect(fleetBrain.getStatus().probing).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(fleetBrain.getStatus().wsGaveUp).toBe(false);
    await vi.advanceTimersByTimeAsync(600000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(fleetBrain.getStatus().probing).toBe(false);
  });

  it('seam: probe ticks drive the real supervisor (60 s throttle) to one hung restart, then fleet-brain switches back', async () => {
    const sup = require('../src/orcha/orcha-supervisor');
    sup._resetForTests();
    let procs = ['Orcha.exe', 'orcha-agent.exe'];
    let portUp = false;
    const kills = [];
    const spawns = [];
    const deps = {
      portOpen: async () => portUp,
      orchaProcs: async () => procs.slice(),
      killProcs: async (names) => { kills.push(names); procs = []; },
      findLauncher: () => 'C:\\fake\\orcha-launch.cmd',
      findAgentExe: () => 'C:\\fake\\orcha-agent.exe',
      spawn: (cmd, args) => { spawns.push([cmd, args]); procs = ['Orcha.exe']; return { unref() {} }; },
      sleep: async () => {},
      now: () => Date.now(),
    };
    const statuses = [];
    T.setEnsureLocalOrcha(() => { sup.ensureRunning(4799, { deps }).then((s) => statuses.push(s)); });
    try {
      await giveUp();
      const probe = vi.fn(async () => portUp);
      T.setProbe(probe);
      for (let i = 0; i < 900 && !kills.length; i++) await vi.advanceTimersByTimeAsync(1000);
      expect(kills).toEqual([sup.ORCHA_IMAGE_NAMES]);
      expect(spawns).toHaveLength(1);
      expect(spawns[0][1]).toEqual(['/d', '/c', 'C:\\fake\\orcha-launch.cmd']);
      expect(statuses).toContain('booting');
      expect(statuses).toContain('restarted');
      expect(probe.mock.calls.length).toBeGreaterThan(0);
      expect(fleetBrain.getStatus().wsGaveUp).toBe(true);

      portUp = true;
      mode = 'manual';
      await vi.advanceTimersByTimeAsync(120000);
      expect(fleetBrain.getStatus().wsGaveUp).toBe(false);
      expect(kills).toHaveLength(1);
      expect(spawns).toHaveLength(1);
    } finally {
      sup._resetForTests();
    }
  });

  it('stale frames from a retired socket are ignored', async () => {
    mode = 'manual';
    fleetBrain.init();
    const s1 = sockets[0];
    s1.open();
    s1.msg({ type: 'connected' });
    s1.msg({ type: 'session_loaded', session_id: 'ct_saved_session' });
    s1.shut();
    await vi.advanceTimersByTimeAsync(3000);
    expect(factory).toHaveBeenCalledTimes(2);
    const s2 = sockets[1];
    s2.open();
    s2.msg({ type: 'connected' });
    s2.msg({ type: 'session_loaded', session_id: 'ct_saved_session' });
    let resolved = false;
    const q = fleetBrain.ask('Q', { requestId: 'Q' });
    q.then(() => { resolved = true; }, () => {});
    expect(sentPrompts(s2)).toEqual(['Q']);
    s1.msg({ type: 'text_delta', delta: 'stale' });
    s1.msg({ type: 'message_complete' });
    await flush();
    expect(resolved).toBe(false);
    expect(T.state().activeId).toBe('Q');
    s2.msg({ type: 'text_delta', delta: 'fresh' });
    s2.msg({ type: 'message_complete' });
    expect(await q).toBe('fresh');
  });

  it("a retired socket's late close/error does not orphan the newer socket", async () => {
    mode = 'manual';
    fleetBrain.init();
    const s1 = sockets[0];
    s1.open();
    s1.msg({ type: 'connected' });
    s1.msg({ type: 'session_loaded', session_id: 'ct_saved_session' });
    const ac = new AbortController();
    const a = fleetBrain.ask('A', { requestId: 'A', signal: ac.signal, detachActiveOnAbort: true });
    a.catch(() => {});
    expect(sentPrompts(s1)).toEqual(['A']);
    ac.abort();
    await vi.advanceTimersByTimeAsync(T.constants.DETACH_GRACE_MS);
    expect(s1.terminate).toHaveBeenCalledTimes(1);
    // ask() lands before the retired socket's close event: a new socket opens.
    const b = fleetBrain.ask('B', { requestId: 'B' });
    expect(factory).toHaveBeenCalledTimes(2);
    const s2 = sockets[1];
    s1.emit('error', new Error('late'));
    s1.emit('close');
    expect(fleetBrain.getStatus().wsState).toBe(WebSocket.CONNECTING);
    s2.open();
    s2.msg({ type: 'connected' });
    s2.msg({ type: 'session_loaded', session_id: 'ct_saved_session' });
    expect(sentPrompts(s2)).toEqual(['B']);
    s2.msg({ type: 'text_delta', delta: 'b' });
    s2.msg({ type: 'message_complete' });
    expect(await b).toBe('b');
    await vi.advanceTimersByTimeAsync(10000);
    expect(factory).toHaveBeenCalledTimes(2);
  });
});
