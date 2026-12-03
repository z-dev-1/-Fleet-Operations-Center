// tests/relay-verify-hook.test.js -- Quick verify wrapper in relay.ask (fake Quick transport, fake claude pool,
// fake fleet-brain). No Electron, no network, no live Quick calls.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'relay-verify-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const relay = require('../src/orcha/relay');
const fleetBrain = require('../src/orcha/fleet-brain');
const V = require('../src/orcha/verify');
const { deferred, flush, makeFakeProc, baseRelaySetup, installFakeFleetBrain, GW_OFF } = require('./helpers/ai-gateway-fakes.cjs');
const T = relay.__test__;

let cc, fbCalls, qt;

function makeQuickTransport() {
  const st = { env: 'electron', window: 'ready', ready: true, connecting: false, socket: 'open', demux: true, activeAsks: 0 };
  const t = {
    st, asks: [],
    state: () => ({ ...st }), hasTemplate: () => true, ready: () => st.ready,
    warm: vi.fn(async () => {}),
    ask: vi.fn((req) => {
      const d = deferred();
      d.req = req;
      d.ok = (text) => d.resolve({ text, segments: 1 });
      d.fail = (code) => d.reject(Object.assign(new Error(code), { code }));
      t.asks.push(d);
      return d.promise;
    }),
    cancel: vi.fn(), configure: vi.fn(), idleCheck: vi.fn(), reloadTemplate: vi.fn(async () => {}),
    templateInfo: vi.fn(() => ({ capturedAt: '2026-11-30T00:00:00.000Z', threadMode: 'fresh', threadKey: true,
      toggles: { privateMode: 'private_mode', webSearch: null, actions: null, agentId: null }, probedWith: null })),
    connect: vi.fn(async () => ({ ok: true })), forget: vi.fn(async () => ({ ok: true })), close: vi.fn(),
  };
  return t;
}

function memStore() {
  const m = new Map();
  return { load: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : d), save: (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); } };
}

function setup(flags) {
  baseRelaySetup(relay);
  T.setGatewayFlags(GW_OFF);
  cc = [];
  T.setClaudeBinExists(() => true);
  T.setSpawn((bin, args) => { const p = makeFakeProc(vi); p.args = args; cc.push(p); return p; });
  T.setAkiFlags({ enabled: false });
  T.setQuickFlags(Object.assign({ enabled: true }, flags || {}));
  qt = makeQuickTransport();
  T.setQuickLaneDeps({ transportFactory: () => qt, logger: { info() {}, warn() {} } });
  fbCalls = installFakeFleetBrain(vi, fleetBrain);
  // A real verifier over the real relay.ask, with an in-memory log store.
  T.setVerifier(V.createVerifier({
    ask: (p, o) => relay.ask(p, o), quickWinnable: relay.quickWinnable, now: Date.now,
    logger: { info() {}, warn() {}, error() {} }, store: memStore(), knownUnitIds: () => new Set(), redact: (s) => s,
  }));
}

const asks = async (n) => { await vi.waitFor(() => expect(qt.asks.length).toBeGreaterThanOrEqual(n), { timeout: 3000 }); };

beforeEach(() => { setup(); T.setVerifyFlags({ mode: 'important', sourceTable: false }); });
afterEach(() => {
  vi.useRealTimers();
  T.setVerifyFlags(null);
  T.setVerifier(null);
  T.setAkiFlags(null);
  T.setQuickFlags(null);
  T.reset();
  relay.setPreference('auto');
  T.setQuickLaneDeps(null);
  T.setGatewayFlags(null);
  fleetBrain.__test__.reset();
  fleetBrain.setLocalAskFn((p, o) => T.localAskFn(p, o));
  vi.restoreAllMocks();
});

const tag = (extra) => Object.assign({ source: 'fleet_chat', verify: { kind: 'fleet-chat' } }, extra || {});

describe('off mode', () => {
  it('returns the Quick answer with exactly one lane call and never touches verifyOut', async () => {
    T.setVerifyFlags({ mode: 'off', sourceTable: true });
    relay.setPreference('quick');
    const verifyOut = {};
    const p = relay.ask('q', tag({ verifyOut }));
    await asks(1);
    qt.asks[0].ok('ANSWER');
    expect(await p).toBe('ANSWER');
    await flush();
    expect(qt.asks).toHaveLength(1);
    expect(verifyOut.verify).toBeUndefined();
  });
  it('ask(p) and ask(p, null) behave as before in every mode', async () => {
    relay.setPreference('quick');
    for (const mode of ['off', 'important', 'everything']) {
      T.setVerifyFlags({ mode, sourceTable: true });
      for (const args of [['q1'], ['q2', null]]) {
        const n = qt.asks.length;
        const p = relay.ask(...args);
        await asks(n + 1);
        qt.asks[n].ok('A');
        if (mode === 'everything') { await asks(n + 2); qt.asks[n + 1].ok('VERDICT: OK'); }
        expect(await p).toBe('A');
        await flush();
        expect(qt.asks).toHaveLength(n + (mode === 'everything' ? 2 : 1));
      }
    }
  });
});
describe('Quick answers', () => {
  it('a tagged call gets one critique pass; the draft is returned and verifyOut is set', async () => {
    relay.setPreference('quick');
    const verifyOut = {};
    const p = relay.ask('q', tag({ verifyOut }));
    await asks(1);
    qt.asks[0].ok('DRAFT');
    await asks(2);
    // base slot is released and the Quick busy count shows only the critique
    expect(T.laneState().quickBusy).toBe(1);
    expect(qt.asks[1].req.text).toContain(V.CRITIQUE_MARKER);
    expect(qt.asks[1].req.text.startsWith(T.QUICK_NO_SEND_GUARD)).toBe(true);
    qt.asks[1].ok('VERDICT: OK');
    expect(await p).toBe('DRAFT');
    expect(verifyOut.verify).toMatchObject({ verdict: 'ok', badge: 'checked', passes: 1 });
    expect(qt.asks).toHaveLength(2);
  });

  it('a corrected answer replaces the draft', async () => {
    relay.setPreference('quick');
    const verifyOut = {};
    const p = relay.ask('q', tag({ verifyOut }));
    await asks(1);
    qt.asks[0].ok('DRAFT');
    await asks(2);
    qt.asks[1].ok('VERDICT: CORRECTED\nISSUES:\n- wrong\nCORRECTED ANSWER:\nBETTER');
    await asks(3);
    qt.asks[2].ok('VERDICT: OK');
    expect(await p).toBe('BETTER');
    expect(verifyOut.verify.badge).toBe('corrected');
  });

  it('the source table drives untagged calls only when enabled', async () => {
    relay.setPreference('quick');
    T.setVerifyFlags({ mode: 'important', sourceTable: false });
    let p = relay.ask('q', { source: 'internal_qa' });
    await asks(1);
    qt.asks[0].ok('A');
    expect(await p).toBe('A');
    await flush();
    expect(qt.asks).toHaveLength(1);
    T.setVerifyFlags({ mode: 'important', sourceTable: true });
    p = relay.ask('q', { source: 'internal_qa' });
    await asks(2);
    qt.asks[1].ok('A');
    await asks(3);
    qt.asks[2].ok('VERDICT: OK');
    expect(await p).toBe('A');
  });

  it('verify:false, skipped sources and critique-marker prompts are never verified', async () => {
    relay.setPreference('quick');
    T.setVerifyFlags({ mode: 'everything', sourceTable: true });
    for (const [prompt, o] of [['q', { source: 'fleet_chat', verify: false }], ['q', { source: 'offline_rewrite' }],
      [V.CRITIQUE_MARKER + ' x', { source: 'fleet_chat', verify: { kind: 'fleet-chat' } }], ['q', { source: 'fleet_chat', __verifyInternal: true }]]) {
      const n = qt.asks.length;
      const p = relay.ask(prompt, o);
      await asks(n + 1);
      qt.asks[n].ok('A');
      expect(await p).toBe('A');
      await flush();
      expect(qt.asks).toHaveLength(n + 1);
    }
  });

  it('healthCheck makes exactly one lane call even in everything mode', async () => {
    relay.setPreference('quick');
    T.setVerifyFlags({ mode: 'everything', sourceTable: true });
    const p = relay.healthCheck();
    await asks(1);
    qt.asks[0].ok('CONNECTED');
    const r = await p;
    await flush();
    expect(r.ok).toBe(true);
    expect(qt.asks).toHaveLength(1);
  });

  it('abort after the draft exists returns the draft; abort before it exists rejects', async () => {
    relay.setPreference('quick');
    const ac = new AbortController();
    const verifyOut = {};
    const p = relay.ask('q', tag({ verifyOut, signal: ac.signal }));
    await asks(1);
    qt.asks[0].ok('DRAFT');
    await asks(2);
    ac.abort();
    expect(await p).toBe('DRAFT');
    expect(verifyOut.verify).toMatchObject({ reason: 'aborted', badge: 'unverified' });
    const pre = new AbortController();
    pre.abort();
    await expect(relay.ask('q', tag({ signal: pre.signal }))).rejects.toThrow();
  });
});

describe('other lanes', () => {
  it('Orcha answering means no critique and verify:null', async () => {
    relay.setPreference('orcha');
    const verifyOut = {};
    const p = relay.ask('q', tag({ verifyOut }));
    await flush();
    await vi.waitFor(() => expect(fbCalls).toHaveLength(1));
    fbCalls[0].ok('ORCHA');
    expect(await p).toBe('ORCHA');
    expect(qt.asks).toHaveLength(0);
    expect(verifyOut.verify).toBe(null);
  });
  it('Quick mode with Quick disabled runs the Orcha cascade and is not verified', async () => {
    T.setQuickFlags({ enabled: false });
    relay.setPreference('quick');
    const verifyOut = {};
    const p = relay.ask('q', tag({ verifyOut }));
    await vi.waitFor(() => expect(fbCalls).toHaveLength(1));
    fbCalls[0].ok('ORCHA');
    expect(await p).toBe('ORCHA');
    expect(qt.asks).toHaveLength(0);
    expect(verifyOut.verify).toBe(null);
  });
});

describe('isolated critiques (__quickOnly, finding 6)', () => {
  it('goes to Quick only even when claude-iso would be first by load', async () => {
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    relay.setPreference('quick-claude');
    const load = vi.spyOn(T.quickLane(), 'load');
    load.mockReturnValueOnce(0).mockReturnValue(5);
    const verifyOut = {};
    const p = relay.ask('q', tag({ verifyOut, isolated: true }));
    await asks(1);
    qt.asks[0].ok('DRAFT');
    await asks(2);
    expect(cc).toHaveLength(0);
    qt.asks[1].ok('VERDICT: OK');
    expect(await p).toBe('DRAFT');
    expect(verifyOut.verify.badge).toBe('checked');
    expect(cc).toHaveLength(0);
  });
});

describe('relay verify exports', () => {
  it('quickWinnable', () => {
    relay.setPreference('quick');
    expect(relay.quickWinnable({ source: 'fleet_chat' })).toBe(true);
    expect(relay.quickWinnable()).toBe(true);
    relay.setPreference('orcha');
    expect(relay.quickWinnable({ source: 'fleet_chat' })).toBe(false);
    expect(relay.quickWinnable({ source: 'fleet_chat', preferQuick: true })).toBe(true);
    relay.setPreference('quick');
    T.setQuickFlags({ enabled: false });
    expect(relay.quickWinnable({ source: 'fleet_chat' })).toBe(false);
    T.setQuickFlags({ enabled: true });
    const untrusted = [...T.QUICK_UNTRUSTED_SOURCES][0];
    expect(relay.quickWinnable({ source: untrusted })).toBe(false);
    expect(relay.quickWinnable({ source: 'fleet_chat', isolated: true })).toBe(false);
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    expect(relay.quickWinnable({ source: untrusted })).toBe(true);
    expect(relay.quickWinnable({ source: 'fleet_chat', isolated: true })).toBe(true);
    qt.st.ready = false;
    expect(relay.quickWinnable({ source: 'fleet_chat' })).toBe(false);
  });
  it('verifyMode / verifyOpts / verifyTimer / verifyWanted follow the mode', () => {
    relay.setPreference('quick');
    expect(relay.verifyMode()).toBe('important');
    const out = {};
    expect(relay.verifyOpts('ui-draft', out, { ref: 'x' })).toEqual({ verify: { kind: 'ui-draft', ref: 'x' }, verifyOut: out });
    expect(relay.verifyTimer(30000, 'fleet_chat')).toBe(90000);
    expect(relay.verifyWanted('fleet_chat', { verify: { kind: 'fleet-chat' } })).toBe(true);
    expect(relay.verifyWanted('fleet_chat', { verify: false })).toBe(false);
    relay.setPreference('orcha');
    expect(relay.verifyTimer(30000, 'fleet_chat')).toBe(30000);
    T.setVerifyFlags({ mode: 'off', sourceTable: true });
    expect(relay.verifyMode()).toBe('off');
    expect(relay.verifyOpts('ui-draft', {}, {})).toEqual({});
    expect(relay.verifyTimer(30000, 'fleet_chat')).toBe(30000);
    expect(relay.verifyWanted('fleet_chat', { verify: { kind: 'fleet-chat' } })).toBe(false);
  });
  it('verifyLog returns the shape the IPC needs and never throws', () => {
    const r = relay.verifyLog({});
    expect(r).toMatchObject({ ok: true, mode: 'important' });
    expect(Array.isArray(r.entries)).toBe(true);
    T.setVerifier({ readLog: () => { throw new Error('x'); } });
    expect(relay.verifyLog({}).ok).toBe(false);
  });
  it('relay.js has no bare in-relay ask( call left (probes use _askBase)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'orcha', 'relay.js'), 'utf8')
      .split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const bare = src.match(/(?<![\w.])ask\(/g) || [];
    // only the wrapper definition `async function ask(` remains
    expect(bare).toHaveLength(1);
  });
});
