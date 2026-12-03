// tests/relay-quick-modes.test.js — the Amazon Quick lane in the relay (design
// 2.5, AC4-AC11, AC19, AC29): the 4 Quick modes, kill switch, availability /
// cooldown skips, untrusted-source gate, isolated routing, status surfaces and
// the Quick API exports. Fake Quick transport (via setQuickLaneDeps), fake
// claude pool, fake fleet-brain, fake Aki spawner. No Electron, no network.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'relay-quick-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const relay = require('../src/orcha/relay');
const fleetBrain = require('../src/orcha/fleet-brain');
const { deferred, flush, makeFakeProc, attachFakeStdin, baseRelaySetup, installFakeFleetBrain, GW_OFF } = require('./helpers/ai-gateway-fakes.cjs');
const T = relay.__test__;
const SLOW = 15000; // tests that exhaust the Orcha lane wait its real 2 s retry sleep
const QUICK_MODES = ['quick', 'quick-orcha', 'quick-claude', 'balanced-all'];
const URL_OK = 'https://us-east-1.quicksight.aws.amazon.com/sn/start/chat';

let cc, fbCalls, qt, aki, laneLogs;

function makeQuickTransport(o = {}) {
  const st = { env: 'electron', window: o.ready === false ? 'none' : 'ready', ready: o.ready !== false, connecting: false, socket: 'open', demux: true, activeAsks: 0 };
  const t = {
    st,
    asks: [],
    hasTpl: o.hasTpl !== false,
    probedWith: o.probedWith === undefined ? null : o.probedWith,
    state: () => ({ ...st }),
    hasTemplate: () => t.hasTpl,
    ready: () => st.ready,
    warm: vi.fn(async () => { st.ready = true; st.window = 'ready'; }),
    ask: vi.fn((req) => {
      const d = deferred();
      d.req = req;
      d.ok = (text) => d.resolve({ text, segments: 1 });
      d.fail = (code, extra) => d.reject(Object.assign(new Error(code), { code }, extra || {}));
      t.asks.push(d);
      return d.promise;
    }),
    cancel: vi.fn(),
    configure: vi.fn(),
    idleCheck: vi.fn(),
    reloadTemplate: vi.fn(async () => {}),
    templateInfo: vi.fn(() => (t.hasTpl ? {
      capturedAt: '2026-11-30T00:00:00.000Z', threadMode: 'fresh', threadKey: true,
      toggles: { privateMode: 'private_mode', webSearch: null, actions: null, agentId: null }, probedWith: t.probedWith,
    } : null)),
    connect: vi.fn(async () => ({ ok: true, threadMode: 'fresh' })),
    forget: vi.fn(async () => ({ ok: true })),
    close: vi.fn(),
  };
  return t;
}

function installQuick(o) {
  const t = makeQuickTransport(o);
  laneLogs = [];
  T.setQuickLaneDeps({ transportFactory: () => t, logger: { info: (m) => laneLogs.push(m), warn: (m) => laneLogs.push(m) } });
  return t;
}

function makeAkiProc() {
  const p = new EventEmitter();
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  attachFakeStdin(p);
  p.pid = 4242;
  p.kill = vi.fn();
  p.reply = (text) => {
    p.stdout.emit('data', Buffer.from([JSON.stringify({ type: 'text_delta', content: text }), JSON.stringify({ type: 'done' })].join('\n') + '\n'));
    p.emit('close', 0);
  };
  p.fail = (code = 1) => p.emit('close', code);
  return p;
}
function installAki() {
  const st = { procs: [] };
  T.setAkiLaneDeps({
    spawn: () => { const p = makeAkiProc(); st.procs.push(p); return p; },
    killTree: vi.fn(), resolveBin: () => 'C:\\fake\\Aki\\Aki.exe', mkdirSync: () => {}, tmpdir: () => os.tmpdir(),
    platform: 'win32', env: {}, logger: { info() {}, warn() {} },
  });
  return st;
}

function setup() {
  baseRelaySetup(relay);
  T.setGatewayFlags(GW_OFF);
  cc = [];
  T.setClaudeBinExists(() => true);
  T.setSpawn((bin, args) => { const p = makeFakeProc(vi); p.args = args; cc.push(p); return p; });
  T.setAkiFlags({ enabled: false });
  aki = installAki();
  T.setQuickFlags({ enabled: true });
  qt = installQuick();
  fbCalls = installFakeFleetBrain(vi, fleetBrain);
}

function ask(prompt, o) {
  const out = { rec: null };
  out.p = relay.ask(prompt, Object.assign({ __gwOnRecord: (r) => { out.rec = r; } }, o || {}));
  out.p.catch(() => {});
  return out;
}
function started() {
  return { quick: qt.asks.length, claude: cc.length, fb: fbCalls.length, aki: aki.procs.length };
}

// Capture relay logger output (it writes to stdout/stderr) during fn.
async function captureLogs(fn) {
  const writes = [];
  const cap = (orig) => function (chunk, ...rest) { writes.push(String(chunk)); return orig.call(this, chunk, ...rest); };
  const ow = process.stdout.write.bind(process.stdout);
  const ew = process.stderr.write.bind(process.stderr);
  const so = vi.spyOn(process.stdout, 'write').mockImplementation(cap(ow));
  const se = vi.spyOn(process.stderr, 'write').mockImplementation(cap(ew));
  try { await fn(); } finally { so.mockRestore(); se.mockRestore(); }
  return writes.join('');
}

beforeEach(() => { setup(); T.setVerifyFlags({ mode: 'off' }); });
afterEach(() => {
  T.setVerifyFlags(null);
  vi.useRealTimers();
  T.setAkiFlags(null);
  T.setAkiLaneDeps(null);
  T.setQuickFlags(null);
  T.reset();
  relay.setPreference('auto');
  T.setQuickLaneDeps(null);
  T.setGatewayFlags(null);
  fleetBrain.__test__.reset();
  fleetBrain.setLocalAskFn((p, o) => T.localAskFn(p, o));
  vi.restoreAllMocks();
});

describe('preferences', () => {
  it('setPreference accepts the 4 Quick modes; isQuickMode follows', () => {
    for (const p of QUICK_MODES) {
      relay.setPreference(p);
      expect(relay.getPreference()).toBe(p);
      expect(relay.isQuickMode()).toBe(true);
    }
    for (const p of ['auto', 'orcha', 'claude', 'balanced', 'balanced3', 'aki', 'aki-orcha', 'aki-claude']) {
      relay.setPreference(p);
      expect(relay.isQuickMode()).toBe(false);
    }
  });
  it('pickLaneN: Quick eligible only when available and healthy', () => {
    expect(T.pickLaneN(['quick', 'orcha'])).toBe('quick');
    qt.st.ready = false;
    expect(T.pickLaneN(['quick', 'orcha'])).toBe('orcha');
    qt.st.ready = true;
    T.markLaneDown('quick');
    expect(T.pickLaneN(['quick', 'orcha'])).toBe('orcha');
  });
});

describe("mode 'quick' (AC4, AC5, AC8, AC9)", () => {
  it('healthy + ready -> answered by Quick, via quick, connected-quick', async () => {
    relay.setPreference('quick');
    const r = ask('q');
    await flush();
    expect(started()).toEqual({ quick: 1, claude: 0, fb: 0, aki: 0 });
    expect(qt.asks[0].req.text).toBe(T.QUICK_NO_SEND_GUARD + '\n\n' + 'q');
    expect(T.laneState().quickBusy).toBe(1);
    qt.asks[0].ok('QUICK');
    expect(await r.p).toBe('QUICK');
    expect(r.rec.via).toBe('quick');
    expect(r.rec.routedLane).toBe('quick');
    expect(T.laneState().quickBusy).toBe(0);
    expect(relay.getStatus().status).toBe('connected-quick');
    expect(relay.getStatus().backends.quick).toBe(true);
  });
  it('Quick fails -> Orcha next, Quick down 60 s; next request starts on Orcha with zero Quick asks', async () => {
    relay.setPreference('quick');
    let r = ask('q');
    await flush();
    qt.asks[0].fail('QUICK_SERVER_ERROR', { started: true });
    await flush();
    expect(fbCalls).toHaveLength(1);
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    expect(r.rec.via).toBe('fleet-brain/ws');
    const until = T.laneState().downUntil.quick;
    expect(until).toBeGreaterThan(Date.now() + 55000);
    expect(relay.queueStats().quickLane.state).toBe('down');
    const logs = await captureLogs(async () => {
      r = ask('q2');
      await flush();
      expect(qt.asks).toHaveLength(1);
      expect(fbCalls).toHaveLength(2);
      fbCalls[1].ok('fb2');
      expect(await r.p).toBe('fb2');
    });
    expect(logs).toContain('quick/quick skipped (cooldown)');
  });
  it('Quick fails, Orcha fails (no in-cascade Claude) -> Claude Code safety net', async () => {
    relay.setPreference('quick');
    const r = ask('q');
    await flush();
    qt.asks[0].fail('QUICK_TIMEOUT');
    await flush();
    fbCalls[0].fail(new Error('boom'));
    await vi.waitFor(() => expect(cc).toHaveLength(1), { timeout: 5000 });
    cc[0].result('cc');
    expect(await r.p).toBe('cc');
    expect(r.rec.via).toBe('claude-code');
    expect(cc).toHaveLength(1);
  }, SLOW);
  for (const [name, prep, code] of [
    ['not configured', (t) => { t.hasTpl = false; }, 'QUICK_NOT_CONFIGURED'],
    ['warming', (t) => { t.st.ready = false; t.st.window = 'none'; t.warm.mockImplementation(async () => {}); }, 'QUICK_WARMING'],
    ['connecting', (t) => { t.st.connecting = true; }, 'QUICK_CONNECTING'],
  ]) {
    it(name + ' -> skipped (' + code + ') without a health change, Orcha answers', async () => {
      prep(qt);
      relay.setPreference('quick');
      let r;
      const logs = await captureLogs(async () => {
        r = ask('q');
        await flush();
        expect(started()).toEqual({ quick: 0, claude: 0, fb: 1, aki: 0 });
        fbCalls[0].ok('fb');
        expect(await r.p).toBe('fb');
      });
      expect(logs).toContain('quick/quick skipped (' + code + ')');
      expect(T.laneState().downUntil.quick).toBe(0);
      expect(qt.ask).not.toHaveBeenCalled();
    });
  }
  it('needs-connect -> skipped without a health change', async () => {
    qt.st.ready = false;
    qt.warm.mockImplementation(async () => { throw Object.assign(new Error('x'), { code: 'QUICK_NEEDS_CONNECT' }); });
    await T.quickLane().warm();
    expect(T.quickLane().availabilityCode()).toBe('QUICK_NEEDS_CONNECT');
    relay.setPreference('quick');
    const r = ask('q');
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 0, fb: 1, aki: 0 });
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    expect(T.laneState().downUntil.quick).toBe(0);
    expect(relay.queueStats().quickLane.state).toBe('needs-connect');
  });
  it('kill switch (enabled:false) -> the auto cascade, Quick never called (AC9)', async () => {
    T.setQuickFlags({ enabled: false });
    relay.setPreference('quick');
    const r = ask('q');
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 0, fb: 1, aki: 0 });
    fbCalls[0].fail(new Error('boom'));
    await flush();
    expect(cc).toHaveLength(1); // the cascade keeps its Claude Code fallback here
    cc[0].result('cc');
    expect(await r.p).toBe('cc');
    expect(r.rec.via).toBe('claude-code');
    expect(qt.ask).not.toHaveBeenCalled();
    expect(relay.getStatus().backends.quick).toBe(false);
  });
});

describe("modes 'quick-orcha' / 'quick-claude' (AC6)", () => {
  it('quick-orcha: idle -> Quick (tie); Quick busier -> Orcha; Quick fails -> Orcha', async () => {
    relay.setPreference('quick-orcha');
    let r = ask('q');
    await flush();
    expect(started()).toEqual({ quick: 1, claude: 0, fb: 0, aki: 0 });
    qt.asks[0].fail('QUICK_SERVER_ERROR', { started: true });
    await flush();
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    expect(r.rec.routedLane).toBe('quick');
    T.reset();
    T.setLaneBusy('quick', 1);
    r = ask('q');
    await flush();
    expect(fbCalls).toHaveLength(2);
    expect(qt.asks).toHaveLength(1);
    fbCalls[1].ok('fb');
    expect(await r.p).toBe('fb');
    expect(r.rec.routedLane).toBe('orcha');
  });
  it('quick-orcha: Quick down -> next request runs Orcha, zero Quick asks (AC5)', async () => {
    relay.setPreference('quick-orcha');
    T.markLaneDown('quick');
    const r = ask('q');
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 0, fb: 1, aki: 0 });
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
  });
  it('quick-claude: idle -> Quick; Quick busier -> Claude; both fail -> Orcha safety net', async () => {
    relay.setPreference('quick-claude');
    T.setLaneBusy('quick', 1);
    let r = ask('q');
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 1, fb: 0, aki: 0 });
    cc[0].result('cc');
    expect(await r.p).toBe('cc');
    T.reset(); // fresh claude worker, busy counters 0
    r = ask('q');
    await flush();
    expect(qt.asks).toHaveLength(1);
    qt.asks[0].fail('QUICK_SERVER_ERROR', { started: true });
    await flush();
    expect(cc).toHaveLength(2);
    cc[1].emit('exit', 1);
    await flush();
    expect(fbCalls).toHaveLength(1);
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    expect(cc).toHaveLength(2); // Orcha lane ran without its in-cascade Claude fallback
  });
  it('QUICK_DEMUX_LOST falls through without marking Quick down', async () => {
    relay.setPreference('quick-claude');
    const r = ask('q');
    await flush();
    qt.asks[0].fail('QUICK_DEMUX_LOST');
    await flush();
    cc[0].result('cc');
    expect(await r.p).toBe('cc');
    expect(T.laneState().downUntil.quick).toBe(0);
  });
  it('QUICK_CONNECTING skip falls through without a health change', async () => {
    qt.st.connecting = true;
    relay.setPreference('quick-claude');
    const r = ask('q');
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 1, fb: 0, aki: 0 });
    cc[0].result('cc');
    expect(await r.p).toBe('cc');
    expect(T.laneState().downUntil.quick).toBe(0);
  });
});

describe("mode 'balanced-all' (AC7)", () => {
  it('Aki off: orcha -> claude -> quick by busy counters', async () => {
    relay.setPreference('balanced-all');
    let r = ask('q');
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 0, fb: 1, aki: 0 });
    fbCalls[0].ok('fb');
    await r.p;
    T.setLaneBusy('orcha', 1);
    r = ask('q');
    await flush();
    expect(cc).toHaveLength(1);
    cc[0].result('cc');
    await r.p;
    T.setLaneBusy('claude', 1);
    r = ask('q');
    await flush();
    expect(qt.asks).toHaveLength(1);
    qt.asks[0].ok('quick');
    expect(await r.p).toBe('quick');
    expect(r.rec.routedLane).toBe('quick');
    expect(r.rec.via).toBe('quick');
  });
  it('Aki on: ties go orcha, claude, aki, quick', async () => {
    T.setAkiFlags({ enabled: true });
    relay.setPreference('balanced-all');
    T.setLaneBusy('orcha', 1); T.setLaneBusy('claude', 1);
    let r = ask('q');
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 0, fb: 0, aki: 1 });
    aki.procs[0].reply('aki');
    expect(await r.p).toBe('aki');
    T.setLaneBusy('aki', 1);
    r = ask('q');
    await flush();
    expect(qt.asks).toHaveLength(1);
    qt.asks[0].ok('quick');
    expect(await r.p).toBe('quick');
  });
  it('Quick not configured -> never the start lane, skipped in the loop', async () => {
    qt.hasTpl = false;
    relay.setPreference('balanced-all');
    T.setLaneBusy('orcha', 1); T.setLaneBusy('claude', 1);
    const r = ask('q');
    await flush();
    expect(r.rec).toBeNull();
    expect(started()).toEqual({ quick: 0, claude: 0, fb: 1, aki: 0 });
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    expect(r.rec.routedLane).toBe('orcha');
  });
});

describe('untrusted sources (AC29)', () => {
  const SOURCES = [...T.QUICK_UNTRUSTED_SOURCES];
  it('has 9 sources', () => { expect(SOURCES).toHaveLength(9); });
  it('allowUntrusted:false -> zero Quick asks in every Quick mode, even when Quick is least busy', async () => {
    for (const mode of QUICK_MODES) {
      relay.setPreference(mode);
      for (const source of SOURCES) {
        T.reset();
        T.setLaneBusy('orcha', 1); T.setLaneBusy('claude', 1);
        const before = started();
        let r;
        const logs = await captureLogs(async () => {
          r = ask('q', { source });
          await flush();
          const now = started();
          expect(now.quick).toBe(before.quick);
          if (now.fb > before.fb) fbCalls[now.fb - 1].ok('fb');
          else if (now.claude > before.claude) cc[now.claude - 1].result('cc');
          else throw new Error('no lane started for ' + mode + ' / ' + source);
          await r.p;
        });
        expect(logs).toContain('untrusted source');
        expect(r.rec.routedLane).not.toBe('quick');
        if (mode === 'quick') expect(r.rec.via).toBe('fleet-brain/ws');
        expect(T.laneState().downUntil.quick).toBe(0);
      }
    }
    expect(qt.ask).not.toHaveBeenCalled();
  });
  it("empty set: mode 'quick', untrusted source -> rec.routedLane 'orcha', log names orcha", async () => {
    relay.setPreference('quick');
    let r;
    const logs = await captureLogs(async () => {
      r = ask('q', { source: 'email_actions' });
      await flush();
      fbCalls[0].ok('fb');
      await r.p;
    });
    expect(r.rec.routedLane).toBe('orcha');
    expect(logs).toContain('quick -> lanes orcha > claude');
    expect(logs).toContain('quick/quick skipped (untrusted source) — next lane orcha');
  });
  it('allowUntrusted:true -> Quick answers email_actions in mode quick', async () => {
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    relay.setPreference('quick');
    const r = ask('q', { source: 'email_actions' });
    await flush();
    expect(qt.asks).toHaveLength(1);
    qt.asks[0].ok('quick');
    expect(await r.p).toBe('quick');
    expect(r.rec.via).toBe('quick');
  });
  it('Quick disabled -> mode quick still runs the auto cascade for an untrusted source', async () => {
    T.setQuickFlags({ enabled: false });
    relay.setPreference('quick');
    const r = ask('q', { source: 'slack_dm_legacy' });
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 0, fb: 1, aki: 0 });
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
  });
  it('trusted sources (fleet_chat, pm_alert_reply) reach Quick', async () => {
    relay.setPreference('quick');
    for (const source of ['fleet_chat', 'pm_alert_reply']) {
      const n = qt.asks.length;
      const r = ask('q', { source });
      await flush();
      expect(qt.asks).toHaveLength(n + 1);
      qt.asks[n].ok('quick');
      expect(await r.p).toBe('quick');
    }
  });
});

describe('preferQuick on a trusted (non-isolated) call', () => {
  it("preference 'auto': Quick answers, no Orcha / Claude; prompt carries the no-send guard", async () => {
    relay.setPreference('auto');
    const r = ask('iq', { preferQuick: true, source: 'internal_qa' });
    await flush();
    expect(started()).toEqual({ quick: 1, claude: 0, fb: 0, aki: 0 });
    const text = qt.asks[0].req.text;
    expect(text.startsWith(T.QUICK_NO_SEND_GUARD)).toBe(true);
    expect(text.endsWith('iq')).toBe(true);
    qt.asks[0].ok('QUICK');
    expect(await r.p).toBe('QUICK');
    expect(r.rec.via).toBe('quick');
  });
  it('the same in every other preference mode (claude, balanced, aki)', async () => {
    for (const mode of ['claude', 'balanced', 'orcha', 'aki']) {
      relay.setPreference(mode);
      const n = qt.asks.length;
      const before = started();
      const r = ask('iq', { preferQuick: true, source: 'internal_qa' });
      await flush();
      expect(qt.asks).toHaveLength(n + 1);
      expect(started().claude).toBe(before.claude);
      expect(started().fb).toBe(before.fb);
      qt.asks[n].ok('Q-' + mode);
      expect(await r.p).toBe('Q-' + mode);
    }
  });
  it('Quick fails -> the Orcha safety net answers', async () => {
    relay.setPreference('auto');
    const r = ask('iq', { preferQuick: true, source: 'internal_qa' });
    await flush();
    qt.asks[0].fail('QUICK_SERVER_ERROR', { started: true });
    await flush();
    expect(fbCalls).toHaveLength(1);
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    expect(r.rec.via).toBe('fleet-brain/ws');
  });
  it('Quick not available -> zero Quick asks, Orcha answers', async () => {
    relay.setPreference('auto');
    qt.st.ready = false;
    const r = ask('iq', { preferQuick: true, source: 'internal_qa' });
    await flush();
    expect(qt.asks).toHaveLength(0);
    expect(fbCalls).toHaveLength(1);
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
  });
  it("untrusted source 'fas_agent': skipped without consent, answered by Quick with consent", async () => {
    relay.setPreference('auto');
    let r = ask('iq', { preferQuick: true, source: 'fas_agent' });
    await flush();
    expect(qt.asks).toHaveLength(0);
    expect(fbCalls).toHaveLength(1);
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    r = ask('iq', { preferQuick: true, source: 'fas_agent' });
    await flush();
    expect(qt.asks).toHaveLength(1);
    qt.asks[0].ok('quick');
    expect(await r.p).toBe('quick');
  });
  it('Quick disabled -> auto cascade, zero Quick asks', async () => {
    T.setQuickFlags({ enabled: false });
    relay.setPreference('auto');
    const r = ask('iq', { preferQuick: true, source: 'internal_qa' });
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 0, fb: 1, aki: 0 });
    fbCalls[0].ok('fb');
    expect(await r.p).toBe('fb');
  });
});

describe('isolated requests (AC10, AC11)', () => {
  const iso = (prompt, o) => ask(prompt, Object.assign({ isolated: true }, o || {}));
  async function noOrchaAfter(fn) {
    const ws = vi.fn(() => Promise.resolve('ws'));
    T.setTryWS(ws);
    const down = { ...T.laneState().downUntil };
    await fn();
    expect(fbCalls).toHaveLength(0);
    expect(ws).not.toHaveBeenCalled();
    expect(T.laneState().downUntil).toEqual(down);
  }
  it('Quick modes, allowUntrusted false -> only the tool-less Claude worker', async () => {
    await noOrchaAfter(async () => {
      for (const mode of ['quick', 'quick-orcha', 'quick-claude']) {
        relay.setPreference(mode);
        const n = cc.length;
        const r = iso('mail');
        await flush();
        expect(cc).toHaveLength(n + 1);
        expect(cc[n].args).toEqual(T.isolatedArgs(''));
        cc[n].result('iso');
        expect(await r.p).toBe('iso');
        expect(r.rec.via).toBe('claude-code/isolated');
      }
      expect(qt.ask).not.toHaveBeenCalled();
    });
  });
  for (const mode of ['quick', 'quick-orcha']) {
    it(mode + ', consent on: Quick first, failure -> Claude worker', async () => {
      T.setQuickFlags({ enabled: true, allowUntrusted: true });
      relay.setPreference(mode);
      await noOrchaAfter(async () => {
        let r = iso('mail');
        await flush();
        expect(qt.asks).toHaveLength(1);
        qt.asks[0].ok('qiso');
        expect(await r.p).toBe('qiso');
        expect(r.rec.via).toBe('quick/isolated');
        expect(laneLogs.join('\n')).toContain('[isolated]');
        r = iso('mail2');
        await flush();
        qt.asks[1].fail('QUICK_SERVER_ERROR', { started: true });
        await flush();
        expect(cc).toHaveLength(1);
        expect(cc[0].args).toEqual(T.isolatedArgs(''));
        cc[0].result('cciso');
        expect(await r.p).toBe('cciso');
        expect(r.rec.via).toBe('claude-code/isolated');
      });
    });
  }
  it('quick-claude, consent on: less loaded, tie -> Quick', async () => {
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    relay.setPreference('quick-claude');
    await noOrchaAfter(async () => {
      const a = iso('m1');
      await flush();
      expect(qt.asks).toHaveLength(1);
      const b = iso('m2');
      await flush();
      expect(cc).toHaveLength(1);
      qt.asks[0].ok('A'); cc[0].result('B');
      expect(await a.p).toBe('A');
      expect(await b.p).toBe('B');
    });
  });
  it('Quick consent on but Quick not available -> Claude worker', async () => {
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    qt.hasTpl = false;
    relay.setPreference('quick');
    const r = iso('mail');
    await flush();
    expect(cc).toHaveLength(1);
    cc[0].result('iso');
    expect(await r.p).toBe('iso');
    expect(r.rec.via).toBe('claude-code/isolated');
  });
  describe('balanced-all rows', () => {
    it('Quick off, Aki off -> only the Claude worker', async () => {
      T.setAkiFlags({ enabled: true, allowUntrusted: false });
      relay.setPreference('balanced-all');
      await noOrchaAfter(async () => {
        const r = iso('m');
        await flush();
        cc[0].result('iso');
        expect(await r.p).toBe('iso');
        expect(r.rec.via).toBe('claude-code/isolated');
      });
      expect(qt.ask).not.toHaveBeenCalled();
      expect(aki.procs).toHaveLength(0);
    });
    it('Quick off, Aki on -> same as balanced3 (tie -> Claude worker, then Aki), zero Quick asks', async () => {
      T.setAkiFlags({ enabled: true, allowUntrusted: true });
      relay.setPreference('balanced-all');
      await noOrchaAfter(async () => {
        const a = iso('m1');
        await flush();
        expect(cc).toHaveLength(1);
        const b = iso('m2');
        await flush();
        expect(aki.procs).toHaveLength(1);
        cc[0].result('A'); aki.procs[0].reply('B');
        expect(await a.p).toBe('A');
        expect(await b.p).toBe('B');
        expect(b.rec.via).toBe('aki/isolated');
      });
      expect(qt.ask).not.toHaveBeenCalled();
    });
    it('Quick on, Aki off -> claude-iso on ties, Quick only when strictly less loaded', async () => {
      T.setQuickFlags({ enabled: true, allowUntrusted: true });
      T.setAkiFlags({ enabled: true, allowUntrusted: false });
      relay.setPreference('balanced-all');
      await noOrchaAfter(async () => {
        const a = iso('m1');
        await flush();
        expect(cc).toHaveLength(1);
        expect(qt.asks).toHaveLength(0);
        const b = iso('m2');
        await flush();
        expect(qt.asks).toHaveLength(1);
        cc[0].result('A'); qt.asks[0].ok('B');
        expect(await a.p).toBe('A');
        expect(await b.p).toBe('B');
        expect(b.rec.via).toBe('quick/isolated');
      });
      expect(aki.procs).toHaveLength(0);
    });
    it('Quick on, Aki on -> load order over claude-iso, aki, quick', async () => {
      T.setQuickFlags({ enabled: true, allowUntrusted: true });
      T.setAkiFlags({ enabled: true, allowUntrusted: true });
      relay.setPreference('balanced-all');
      await noOrchaAfter(async () => {
        const a = iso('m1');
        await flush();
        const b = iso('m2');
        await flush();
        const c = iso('m3');
        await flush();
        expect(started()).toEqual({ quick: 1, claude: 1, fb: 0, aki: 1 });
        cc[0].result('A'); aki.procs[0].reply('B'); qt.asks[0].ok('C');
        expect(await a.p).toBe('A');
        expect(await b.p).toBe('B');
        expect(await c.p).toBe('C');
        expect([a.rec.via, b.rec.via, c.rec.via]).toEqual(['claude-code/isolated', 'aki/isolated', 'quick/isolated']);
      });
    });
  });
  it('preferAki with Aki consent -> Aki first even in a Quick mode with Quick consent (AC11)', async () => {
    T.setAkiFlags({ enabled: true, allowUntrusted: true });
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    relay.setPreference('quick');
    const r = iso('dbr', { preferAki: true, source: 'fleet_dbr' });
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 0, fb: 0, aki: 1 });
    aki.procs[0].reply('akiiso');
    expect(await r.p).toBe('akiiso');
    expect(r.rec.via).toBe('aki/isolated');
  });
  it('preferQuick: Quick first in any mode with consent; without consent -> Claude worker', async () => {
    relay.setPreference('auto');
    let r = iso('m', { preferQuick: true });
    await flush();
    expect(started()).toEqual({ quick: 0, claude: 1, fb: 0, aki: 0 });
    cc[0].result('iso');
    expect(await r.p).toBe('iso');
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    r = iso('m', { preferQuick: true });
    await flush();
    expect(qt.asks).toHaveLength(1);
    // The no-send guard rides on isolated Quick asks too.
    expect(qt.asks[0].req.text).toBe(T.QUICK_NO_SEND_GUARD + '\n\n' + 'm');
    qt.asks[0].ok('q');
    expect(await r.p).toBe('q');
    expect(r.rec.via).toBe('quick/isolated');
  });
  it('isolatedLaneAvailable matrix', () => {
    T.setClaudeBinExists(() => false);
    relay.setPreference('quick');
    expect(relay.isolatedLaneAvailable()).toBe(false);
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    expect(relay.isolatedLaneAvailable()).toBe(true);
    qt.st.ready = false;
    expect(relay.isolatedLaneAvailable()).toBe(false);
    qt.st.ready = true;
    T.setQuickFlags({ enabled: false, allowUntrusted: true });
    expect(relay.isolatedLaneAvailable()).toBe(false);
    T.setQuickFlags({ enabled: true, allowUntrusted: true });
    relay.setPreference('auto');
    expect(relay.isolatedLaneAvailable()).toBe(false);
    T.setClaudeBinExists(() => true);
    expect(relay.isolatedLaneAvailable()).toBe(true);
  });
});

describe('status surfaces', () => {
  it('queueStats().quickLane and getStatus().backends.quick', () => {
    relay.setPreference('quick');
    expect(relay.queueStats().quickLane).toMatchObject({ configured: true, state: 'up', enabled: true, active: true, allowUntrusted: false, busy: 0 });
    expect(relay.getStatus().backends.quick).toBe(true);
    T.markLaneDown('quick');
    expect(relay.getStatus().backends.quick).toBe(false);
    T.reset();
    relay.setPreference('auto');
    expect(relay.queueStats().quickLane.active).toBe(false);
    expect(relay.getStatus().backends.quick).toBe(false);
  });
  it('fresh lane with no template -> not-configured (AC3)', () => {
    qt = installQuick({ hasTpl: false });
    expect(relay.queueStats().quickLane.state).toBe('not-configured');
    expect(relay.queueStats().quickLane.configured).toBe(false);
  });
});

describe('Quick API exports', () => {
  it('testQuick: not configured -> QUICK_NOT_CONFIGURED; cold window -> waits and returns PONG (AC19)', async () => {
    qt.hasTpl = false;
    expect(await relay.testQuick()).toEqual({ ok: false, error: 'QUICK_NOT_CONFIGURED' });
    qt.hasTpl = true;
    qt.st.ready = false;
    const p = relay.testQuick();
    await flush();
    expect(qt.asks).toHaveLength(1);
    expect(qt.asks[0].req.coldOk).toBe(true);
    qt.asks[0].ok(' PONG \n');
    expect(await p).toEqual({ ok: true, response: 'PONG' });
  });
  it('testQuick: failure -> {ok:false, error: code}', async () => {
    const p = relay.testQuick();
    await flush();
    qt.asks[0].fail('QUICK_AUTH');
    expect(await p).toEqual({ ok: false, error: 'QUICK_AUTH' });
  });
  it('setPreference(quick) warms; setPreference(auto) calls idleCheck, not warm', () => {
    const lane = T.quickLane();
    const warm = vi.spyOn(lane, 'warm');
    const idle = vi.spyOn(lane, 'idleCheck');
    relay.setPreference('quick');
    expect(warm).toHaveBeenCalledTimes(1);
    expect(idle).not.toHaveBeenCalled();
    relay.setPreference('auto');
    expect(warm).toHaveBeenCalledTimes(1);
    expect(idle).toHaveBeenCalledTimes(1);
    relay.setPreference('quick', { init: true });
    relay.setPreference('auto', { init: true });
    expect(warm).toHaveBeenCalledTimes(1);
    expect(idle).toHaveBeenCalledTimes(1);
  });
  it('warmQuick does nothing outside a Quick mode or with Quick disabled', () => {
    const warm = vi.spyOn(T.quickLane(), 'warm');
    relay.warmQuick();
    T.setQuickFlags({ enabled: false });
    relay.setPreference('quick');
    relay.warmQuick();
    expect(warm).not.toHaveBeenCalled();
  });
  it('warmQuick and testQuick push the saved flags (chatUrl, agentId, privateMode) before the first window load', async () => {
    qt = installQuick({ ready: false });
    T.setQuickFlags({ enabled: true, chatUrl: URL_OK, agentId: 'agent-1', privateMode: false });
    relay.setPreference('quick');
    await flush();
    expect(qt.warm).toHaveBeenCalled();
    expect(qt.configure).toHaveBeenCalledWith({ agentId: 'agent-1', privateMode: false, chatUrl: URL_OK });
    const firstWarm = qt.warm.mock.invocationCallOrder[0];
    expect(qt.configure.mock.invocationCallOrder[0]).toBeLessThan(firstWarm);
    const p = relay.testQuick();
    await flush();
    expect(qt.asks[0].req).toMatchObject({ agentId: 'agent-1', privateMode: false });
    qt.asks[0].ok('PONG');
    await p;
  });
  it('quickRoutable matrix', () => {
    expect(relay.quickRoutable()).toBe(false);
    relay.setPreference('quick');
    expect(relay.quickRoutable()).toBe(true);
    T.setQuickFlags({ enabled: false });
    expect(relay.quickRoutable()).toBe(false);
    T.setQuickFlags({ enabled: true });
    qt.hasTpl = false;
    expect(relay.quickRoutable()).toBe(false);
  });
  it('quickStatus: enums only; reconnectSuggested follows probedWith vs flags', () => {
    let s = relay.quickStatus();
    expect(s).toMatchObject({ configured: true, capturedAt: '2026-11-30T00:00:00.000Z', threadMode: 'fresh', demux: true, reconnectSuggested: false });
    expect(Object.keys(s).sort()).toEqual(['actions', 'agentId', 'capturedAt', 'configured', 'demux', 'privateMode', 'reconnectSuggested', 'state', 'threadMode', 'webSearch']);
    qt.probedWith = { privateMode: true, agentSet: false };
    expect(relay.quickStatus().reconnectSuggested).toBe(false);
    T.setQuickFlags({ enabled: true, privateMode: false });
    expect(relay.quickStatus().reconnectSuggested).toBe(true);
    T.setQuickFlags({ enabled: true, agentId: 'agent1' });
    expect(relay.quickStatus().reconnectSuggested).toBe(true);
    qt.probedWith = null;
    expect(relay.quickStatus().reconnectSuggested).toBe(false);
  });
  it('connectQuick passes the current privateMode / agentId / chatUrl; warms in a Quick mode', async () => {
    T.setQuickFlags({ enabled: true, privateMode: false, agentId: 'agent1', chatUrl: URL_OK });
    relay.setPreference('quick');
    const spy = vi.spyOn(T.quickLane(), 'connect');
    const warm = vi.spyOn(T.quickLane(), 'warm');
    expect(await relay.connectQuick()).toEqual({ ok: true });
    expect(spy).toHaveBeenCalledWith({ privateMode: false, agentId: 'agent1', chatUrl: URL_OK });
    expect(qt.connect).toHaveBeenCalledWith({ privateMode: false, agentId: 'agent1', chatUrl: URL_OK });
    expect(warm).toHaveBeenCalledTimes(1);
    qt.connect.mockResolvedValueOnce({ ok: false, code: 'QUICK_CONNECT_CANCELLED' });
    expect(await relay.connectQuick()).toEqual({ ok: false, code: 'QUICK_CONNECT_CANCELLED' });
  });
  it('forgetQuick returns the lane result; shutdownQuick closes the transport', async () => {
    expect(await relay.forgetQuick()).toEqual({ ok: true });
    qt.forget.mockResolvedValueOnce({ ok: false, code: 'QUICK_CONNECTING' });
    expect(await relay.forgetQuick()).toEqual({ ok: false, code: 'QUICK_CONNECTING' });
    relay.queueStats(); // transport exists
    relay.shutdownQuick();
    expect(qt.close).toHaveBeenCalledTimes(1);
  });
});
