// tests/relay-preference-parity.test.js — golden behavior of the legacy AI
// preferences (auto / orcha / claude / balanced) after the N-lane router and
// the _orchaCascade extraction (FEAT-002). The Aki lane is installed with fake
// deps and its flags ON in every test to prove old modes never reach it.
// No real AI / socket / process.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'relay-parity-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const relay = require('../src/orcha/relay');
const fleetBrain = require('../src/orcha/fleet-brain');
const { flush, makeFakeProc, baseRelaySetup, installFakeFleetBrain, GW_OFF } = require('./helpers/ai-gateway-fakes.cjs');
const T = relay.__test__;

let ccProcs, akiSpawns, akiProcs, fbCalls, quickT;
// Ready, configured fake Quick transport with Quick enabled + allowUntrusted:
// legacy modes must still never call its ask or warm (AC2).
function fakeQuickTransport() {
  const st = { env: 'electron', window: 'ready', ready: true, connecting: false, socket: 'open', demux: true, activeAsks: 0 };
  return {
    state: () => ({ ...st }), hasTemplate: () => true, ready: () => true,
    warm: vi.fn(async () => {}), ask: vi.fn(async () => ({ text: 'quick', segments: 1 })),
    cancel: vi.fn(), configure: vi.fn(), idleCheck: vi.fn(), reloadTemplate: vi.fn(async () => {}),
    templateInfo: () => null, connect: vi.fn(), forget: vi.fn(), close: vi.fn(),
  };
}
function setup() {
  baseRelaySetup(relay);
  T.setGatewayFlags(GW_OFF);
  ccProcs = [];
  akiSpawns = [];
  akiProcs = [];
  T.setClaudeBinExists(() => true);
  T.setSpawn(() => { const p = makeFakeProc(vi); ccProcs.push(p); return p; });
  T.setAkiFlags({ enabled: true, allowUntrusted: true });
  quickT = fakeQuickTransport();
  T.setQuickFlags({ enabled: true, allowUntrusted: true });
  T.setQuickLaneDeps({ transportFactory: () => quickT, logger: { info() {}, warn() {} } });
  T.setAkiLaneDeps({
    spawn: (bin, args) => {
      akiSpawns.push(args);
      const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.pid = 1; p.kill = () => {};
      p.stdin = new PassThrough(); p.stdin.resume();
      p.reply = (text) => {
        p.stdout.emit('data', Buffer.from([JSON.stringify({ type: 'text_delta', content: text }), JSON.stringify({ type: 'done' })].join('\n') + '\n'));
        p.emit('close', 0);
      };
      akiProcs.push(p);
      return p;
    },
    killTree: () => {}, resolveBin: () => 'C:\\fake\\Aki\\Aki.exe', mkdirSync: () => {}, tmpdir: () => os.tmpdir(),
    platform: 'win32', env: {}, logger: { info() {}, warn() {} },
  });
  fbCalls = installFakeFleetBrain(vi, fleetBrain);
}
function ask(prompt, o) {
  const out = { rec: null };
  out.p = relay.ask(prompt, Object.assign({ __gwOnRecord: (r) => { out.rec = r; } }, o || {}));
  out.p.catch(() => {});
  return out;
}

beforeEach(() => { setup(); T.setVerifyFlags({ mode: 'off' }); });
afterEach(() => {
  T.setVerifyFlags(null);
  T.setAkiFlags(null);
  T.setAkiLaneDeps(null);
  T.setQuickFlags(null);
  T.setGatewayFlags(null);
  T.reset();
  relay.setPreference('auto');
  T.setQuickLaneDeps(null);
  fleetBrain.__test__.reset();
  fleetBrain.setLocalAskFn((p, o) => T.localAskFn(p, o));
  vi.restoreAllMocks();
});

describe('setPreference / VALID_PREFERENCES', () => {
  it('exports the 12 preferences and maps unknown values to auto', () => {
    expect(relay.VALID_PREFERENCES).toEqual(['auto', 'orcha', 'claude', 'balanced', 'balanced3', 'aki', 'aki-orcha', 'aki-claude',
      'quick', 'quick-orcha', 'quick-claude', 'balanced-all']);
    for (const p of relay.VALID_PREFERENCES) { relay.setPreference(p); expect(relay.getPreference()).toBe(p); }
    relay.setPreference('nope'); expect(relay.getPreference()).toBe('auto');
    relay.setPreference(undefined); expect(relay.getPreference()).toBe('auto');
  });
});

describe("preference 'claude' (unchanged)", () => {
  it('success -> via claude-code, no fleet-brain', async () => {
    relay.setPreference('claude');
    const r = ask('q');
    await flush();
    expect(ccProcs).toHaveLength(1);
    ccProcs[0].result('cc-answer');
    expect(await r.p).toBe('cc-answer');
    expect(r.rec.via).toBe('claude-code');
    expect(fbCalls).toHaveLength(0);
    expect(akiSpawns).toHaveLength(0);
    expect(relay.getStatus().status).toBe('connected-claude');
  });
  it('failure -> throws Claude Code unavailable, no fallback', async () => {
    relay.setPreference('claude');
    const r = ask('q');
    await flush();
    ccProcs[0].emit('exit', 1);
    await expect(r.p).rejects.toThrow('Claude Code unavailable (preference=claude)');
    expect(fbCalls).toHaveLength(0);
    expect(ccProcs).toHaveLength(1);
    expect(akiSpawns).toHaveLength(0);
  });
});

describe("preference 'orcha' (unchanged)", () => {
  it('fleet-brain success -> via fleet-brain/ws', async () => {
    relay.setPreference('orcha');
    const r = ask('q');
    await flush();
    expect(fbCalls).toHaveLength(1);
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    expect(r.rec.via).toBe('fleet-brain/ws');
    expect(ccProcs).toHaveLength(0);
    expect(akiSpawns).toHaveLength(0);
  });
  it('fleet-brain failure -> WS; never Claude, never Aki', async () => {
    relay.setPreference('orcha');
    T.setTryWS(() => Promise.resolve('ws-text'));
    const r = ask('q');
    await flush();
    fbCalls[0].fail(new Error('boom'));
    expect(await r.p).toBe('ws-text');
    expect(r.rec.via).toBe('ws');
    expect(ccProcs).toHaveLength(0);
    expect(akiSpawns).toHaveLength(0);
  });
});

describe("preference 'auto' (unchanged)", () => {
  it('fleet-brain down -> WS (none) -> Claude Code', async () => {
    const r = ask('q');
    await flush();
    fbCalls[0].fail(new Error('boom'));
    await flush();
    expect(ccProcs).toHaveLength(1);
    ccProcs[0].result('cc');
    expect(await r.p).toBe('cc');
    expect(r.rec.via).toBe('claude-code');
    expect(akiSpawns).toHaveLength(0);
  });
});

describe("preference 'balanced' (unchanged)", () => {
  it('_pickLane truth table (== pickLaneN([orcha, claude]))', () => {
    const both = () => [T.pickLane(), T.pickLaneN(['orcha', 'claude'])];
    expect(both()).toEqual(['orcha', 'orcha']);            // both healthy, idle -> Orcha
    T.setLaneBusy('orcha', 2); T.setLaneBusy('claude', 1);
    expect(both()).toEqual(['claude', 'claude']);          // claudeBusy < orchaBusy
    T.setLaneBusy('claude', 2);
    expect(both()).toEqual(['orcha', 'orcha']);            // tie -> Orcha
    T.setLaneBusy('orcha', 0); T.setLaneBusy('claude', 0);
    T.markLaneDown('orcha');
    expect(both()).toEqual(['claude', 'claude']);          // Orcha down -> Claude
    T.reset();
    T.markLaneDown('claude');
    expect(both()).toEqual(['orcha', 'orcha']);            // Claude down -> Orcha
    T.markLaneDown('orcha');
    expect(both()).toEqual(['orcha', 'orcha']);            // both down -> Orcha
  });
  it('Orcha lane -> fleet-brain, busy counter released', async () => {
    relay.setPreference('balanced');
    const r = ask('q');
    await flush();
    expect(T.laneState().orchaBusy).toBe(1);
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    expect(T.laneState().orchaBusy).toBe(0);
    expect(akiSpawns).toHaveLength(0);
  });
  it('Claude lane success -> via balanced/claude', async () => {
    relay.setPreference('balanced');
    T.setLaneBusy('orcha', 1);
    const r = ask('q');
    await flush();
    ccProcs[0].result('cc');
    expect(await r.p).toBe('cc');
    expect(r.rec.via).toBe('balanced/claude');
    expect(fbCalls).toHaveLength(0);
  });
  it('Claude lane failure -> marks Claude down and falls into the cascade', async () => {
    relay.setPreference('balanced');
    T.setLaneBusy('orcha', 1);
    const r = ask('q');
    await flush();
    ccProcs[0].emit('exit', 1);
    await flush();
    expect(fbCalls).toHaveLength(1);
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    expect(r.rec.via).toBe('fleet-brain/ws');
    expect(T.laneState().downUntil.claude).toBeGreaterThan(0);
    expect(T.laneState().claudeBusy).toBe(0);
    expect(akiSpawns).toHaveLength(0);
  });
});

describe('legacy modes never reach Aki (flags on, allowUntrusted on)', () => {
  for (const pref of ['auto', 'orcha', 'claude', 'balanced']) {
    it(pref + ': isolated request -> exactly one tool-less Claude spawn', async () => {
      relay.setPreference(pref);
      const r = ask('secret mail', { isolated: true });
      await flush();
      expect(ccProcs).toHaveLength(1);
      ccProcs[0].result('iso');
      expect(await r.p).toBe('iso');
      expect(r.rec.via).toBe('claude-code/isolated');
      expect(akiSpawns).toHaveLength(0);
      expect(fbCalls).toHaveLength(0);
      expect(relay.getStatus().backends.aki).toBe(false);
      expect(relay.queueStats().akiLane.active).toBe(false);
    });
  }
  it('isolatedLaneAvailable unchanged in legacy modes (claude binary only)', () => {
    T.setClaudeBinExists(() => false);
    for (const pref of ['auto', 'orcha', 'claude', 'balanced']) {
      relay.setPreference(pref);
      expect(relay.isolatedLaneAvailable()).toBe(false);
    }
    T.setClaudeBinExists(() => true);
    expect(relay.isolatedLaneAvailable()).toBe(true);
  });
});

describe('legacy modes never reach Quick (AC2: Quick enabled, configured, ready, allowUntrusted on)', () => {
  const LEGACY = ['auto', 'orcha', 'claude', 'balanced', 'balanced3', 'aki', 'aki-orcha', 'aki-claude'];
  // Answer whichever transport the request started on.
  function answer(before) {
    if (fbCalls.length > before.fb) { fbCalls[fbCalls.length - 1].ok('fb'); return; }
    if (ccProcs.length > before.cc) { ccProcs[ccProcs.length - 1].result('cc'); return; }
    if (akiProcs.length > before.aki) { akiProcs[akiProcs.length - 1].reply('aki'); return; }
    throw new Error('no transport started');
  }
  for (const pref of LEGACY) {
    for (const isolated of [false, true]) {
      it(pref + (isolated ? ' isolated' : '') + ': Quick ask and warm never called', async () => {
        relay.setPreference(pref);
        const before = { fb: fbCalls.length, cc: ccProcs.length, aki: akiProcs.length };
        const r = ask('q', isolated ? { isolated: true } : {});
        await flush();
        answer(before);
        await r.p;
        expect(r.rec.via).not.toMatch(/quick/);
        expect(quickT.ask).not.toHaveBeenCalled();
        expect(quickT.warm).not.toHaveBeenCalled();
        expect(relay.getStatus().backends.quick).toBe(false);
        expect(relay.queueStats().quickLane.active).toBe(false);
      });
    }
  }
});
