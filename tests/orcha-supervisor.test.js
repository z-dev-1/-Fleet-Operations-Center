import { describe, it, expect, beforeEach } from 'vitest';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

const sup = require('../src/orcha/orcha-supervisor');

function deps(over = {}) {
  const calls = { spawn: 0, args: null };
  const d = {
    portOpen: async () => false,
    orchaProcs: async () => [],
    findAgentExe: () => 'C:\\fake\\orcha-agent.exe',
    spawn: (exe, args) => { calls.spawn++; calls.args = [exe, ...args]; return { pid: 123, unref() {} }; },
    ...over,
  };
  return { d, calls };
}

describe('orcha-supervisor.ensureRunning', () => {
  beforeEach(() => sup._resetForTests());

  it('does nothing when Orcha already answers on the port', async () => {
    const { d, calls } = deps({ portOpen: async () => true });
    expect(await sup.ensureRunning(4799, { deps: d })).toBe('running');
    expect(calls.spawn).toBe(0);
  });

  it('never spawns while any Orcha process is alive (no duplicate fight)', async () => {
    const { d, calls } = deps({ orchaProcs: async () => ['orcha-daemon.exe'] });
    expect(await sup.ensureRunning(4799, { deps: d })).toBe('booting');
    expect(calls.spawn).toBe(0);
  });

  it('never spawns when the process list cannot be read', async () => {
    const { d, calls } = deps({ orchaProcs: async () => null });
    expect(await sup.ensureRunning(4799, { deps: d })).toBe('unknown-procs');
    expect(calls.spawn).toBe(0);
  });

  it('starts exactly one agent when nothing is running', async () => {
    const { d, calls } = deps();
    expect(await sup.ensureRunning(4799, { deps: d })).toBe('spawned');
    expect(calls.spawn).toBe(1);
    expect(calls.args).toEqual(['C:\\fake\\orcha-agent.exe', '--no-auth', '--port', '4799']);
  });

  it('throttles checks and enforces a spawn cooldown', async () => {
    const { d, calls } = deps();
    await sup.ensureRunning(4799, { deps: d });
    expect(await sup.ensureRunning(4799, { deps: d })).toBe('throttled');
    expect(await sup.ensureRunning(4799, { deps: d, force: true })).toBe('cooldown');
    expect(calls.spawn).toBe(1);
  });

  it('is single-flight for concurrent callers', async () => {
    let n = 0;
    const { d } = deps({ portOpen: async () => { n++; await new Promise(r => setTimeout(r, 20)); return true; } });
    const [a, b] = await Promise.all([sup.ensureRunning(4799, { deps: d }), sup.ensureRunning(4799, { deps: d })]);
    expect(a).toBe('running'); expect(b).toBe('running'); expect(n).toBe(1);
  });

  it('reports not-installed instead of spawning', async () => {
    const { d, calls } = deps({ findAgentExe: () => null });
    expect(await sup.ensureRunning(4799, { deps: d })).toBe('not-installed');
    expect(calls.spawn).toBe(0);
  });
});

describe('orcha-supervisor hung restart', () => {
  beforeEach(() => sup._resetForTests());

  const MIN = 60 * 1000;
  const LAUNCHER = 'C:\\fake\\orcha-launch.cmd';

  function hung(over = {}) {
    const s = {
      t: 0,
      open: false,
      procs: ['Orcha.exe', 'orcha-agent.exe'],
      kills: [],
      spawns: [],
    };
    const d = {
      portOpen: async () => s.open,
      orchaProcs: async () => (s.procs === null ? null : [...s.procs]),
      findAgentExe: () => 'C:\\fake\\orcha-agent.exe',
      spawn: (cmd, args) => { s.spawns.push([cmd, args]); return { pid: 456, unref() {} }; },
      killProcs: async (names) => { s.kills.push([...names]); s.procs = []; },
      findLauncher: () => LAUNCHER,
      sleep: async () => {},
      now: () => s.t,
      ...over,
    };
    const run = (opts = {}) => sup.ensureRunning(4799, { deps: d, force: true, ...opts });
    // Check every 2 min up to `to` (the fleet-brain cadence while Orcha is down).
    const advance = async (to, opts) => {
      while (s.t + 2 * MIN < to) { s.t += 2 * MIN; await run(opts); }
      s.t = to;
      return run(opts);
    };
    return { s, d, run, advance };
  }

  it('waits while unanswered < 5 min', async () => {
    const { s, run, advance } = hung();
    expect(await run()).toBe('booting');
    expect(await advance(5 * MIN - 1)).toBe('booting');
    expect(s.kills).toHaveLength(0);
    expect(s.spawns).toHaveLength(0);
  });

  it('restarts after 5 min: kills only the four Orcha image names, launches orcha-launch.cmd once', async () => {
    const { s, run, advance } = hung();
    expect(await run()).toBe('booting');
    expect(await advance(5 * MIN)).toBe('restarted');
    expect(s.kills).toEqual([['Orcha.exe', 'orcha-agent.exe', 'orcha-daemon.exe', 'orcha-web-daemon.exe']]);
    expect(s.kills[0]).toEqual([...sup.ORCHA_IMAGE_NAMES]);
    expect(s.spawns).toHaveLength(1);
    expect(s.spawns[0][1]).toEqual(['/d', '/c', LAUNCHER]);
    expect(s.spawns.some(([cmd]) => /orcha-agent\.exe$/i.test(cmd))).toBe(false);

    const args = sup._killArgs(sup.ORCHA_IMAGE_NAMES);
    expect(args).toEqual(['/F', '/IM', 'Orcha.exe', '/IM', 'orcha-agent.exe', '/IM', 'orcha-daemon.exe', '/IM', 'orcha-web-daemon.exe']);
    expect(args).not.toContain('/T');
    expect(Object.isFrozen(sup.ORCHA_IMAGE_NAMES)).toBe(true);
  });

  it('rate limit: max one restart per 10 min', async () => {
    const { s, run, advance } = hung();
    await run();
    expect(await advance(5 * MIN)).toBe('restarted');
    // Orcha came back up as processes but the port is still closed.
    s.procs = ['Orcha.exe', 'orcha-daemon.exe'];
    s.t = 6 * MIN;
    expect(await run()).toBe('booting');
    expect(await advance(11 * MIN)).toBe('hung-cooldown'); // 5 min unanswered, 6 min since restart
    expect(s.kills).toHaveLength(1);
    expect(await advance(15 * MIN)).toBe('restarted'); // 10 min since restart
    expect(s.kills).toHaveLength(2);
    expect(s.spawns).toHaveLength(2);
  });

  it('port answering resets the hung clock', async () => {
    const { s, run, advance } = hung();
    expect(await run()).toBe('booting');
    s.t = 3 * MIN; s.open = true;
    expect(await run()).toBe('running');
    s.t = 4 * MIN; s.open = false;
    expect(await run()).toBe('booting');
    expect(await advance(9 * MIN - 1000)).toBe('booting');
    s.t = 9 * MIN;
    expect(await run()).toBe('restarted');
    expect(s.kills).toHaveLength(1);
  });

  it('a long gap between checks restarts the hung clock (Orcha recovered unseen in between)', async () => {
    const { s, run, advance } = hung();
    // App start: Orcha booting. fleet-brain then connects and stops calling ensureRunning.
    expect(await run()).toBe('booting');
    // Hours later Orcha reboots: the first check must not count the old observation.
    s.t = 180 * MIN;
    expect(await run()).toBe('booting');
    expect(await advance(180 * MIN + 4 * MIN)).toBe('booting');
    expect(s.kills).toHaveLength(0);
    // A gap just over 4 min also restarts the clock.
    s.t += 4 * MIN + 1;
    expect(await run()).toBe('booting');
    expect(s.kills).toHaveLength(0);
    // Still continuously unanswered 5 min later: genuinely hung.
    expect(await advance(s.t + 5 * MIN)).toBe('restarted');
    expect(s.kills).toHaveLength(1);
  });

  it('never launches if Orcha processes survive the kill (no duplicates)', async () => {
    const sleeps = [];
    const { s, run } = hung({
      killProcs: async (names) => { s.kills.push([...names]); },
      sleep: async (ms) => { sleeps.push(ms); },
    });
    await run();
    s.t = 3 * MIN; await run(); // checks no more than 4 min apart
    s.t = 5 * MIN;
    expect(await run()).toBe('kill-failed');
    expect(s.spawns).toHaveLength(0);
    expect(sleeps).toEqual([2000, 2000, 2000, 2000]);
    s.t = 7 * MIN;
    expect(await run()).toBe('hung-cooldown');
    expect(s.kills).toHaveLength(1);
    expect(s.spawns).toHaveLength(0);
  });

  it('never launches when the process list cannot be read after the kill', async () => {
    const { s, run } = hung({
      killProcs: async (names) => { s.kills.push([...names]); s.procs = null; },
    });
    await run();
    s.t = 3 * MIN; await run(); // checks no more than 4 min apart
    s.t = 5 * MIN;
    expect(await run()).toBe('kill-failed');
    expect(s.spawns).toHaveLength(0);
  });

  it('no duplicate spawn right after a restart', async () => {
    const { s, run } = hung();
    await run();
    s.t = 3 * MIN; await run(); // checks no more than 4 min apart
    s.t = 5 * MIN;
    expect(await run()).toBe('restarted');
    s.procs = [];
    s.t = 6 * MIN;
    expect(await run()).toBe('cooldown');
    expect(s.spawns).toHaveLength(1);
  });

  it('single-flight: concurrent checks while hung kill once', async () => {
    const { s, run } = hung();
    await run();
    s.t = 3 * MIN; await run(); // checks no more than 4 min apart
    s.t = 5 * MIN;
    const [a, b] = await Promise.all([run(), run()]);
    expect(a).toBe('restarted'); expect(b).toBe('restarted');
    expect(s.kills).toHaveLength(1);
    expect(s.spawns).toHaveLength(1);
  });

  it('unknown process list never kills', async () => {
    const { s, run } = hung();
    s.procs = null;
    for (const m of [0, 3, 6, 10]) {
      s.t = m * MIN;
      expect(await run()).toBe('unknown-procs');
    }
    expect(s.kills).toHaveLength(0);
    expect(s.spawns).toHaveLength(0);
  });

  it('launcher missing falls back to the existing agent spawn', async () => {
    const { s, run } = hung({ findLauncher: () => null });
    await run();
    s.t = 3 * MIN; await run(); // checks no more than 4 min apart
    s.t = 5 * MIN;
    expect(await run()).toBe('restarted');
    expect(s.spawns).toEqual([['C:\\fake\\orcha-agent.exe', ['--no-auth', '--port', '4799']]]);
  });

  it('hungAfterMs 0 disables restart', async () => {
    const { s, run } = hung();
    await run({ hungAfterMs: 0 });
    s.t = 60 * MIN;
    expect(await run({ hungAfterMs: 0 })).toBe('booting');
    expect(s.kills).toHaveLength(0);
  });

  it('opts.hungAfterMs / restartCooldownMs override the defaults', async () => {
    const { s, run } = hung();
    const o = { hungAfterMs: 1000, restartCooldownMs: 2000 };
    await run(o);
    s.t = 1000;
    expect(await run(o)).toBe('restarted');
    s.procs = ['orcha-agent.exe'];
    s.t = 1500;
    expect(await run(o)).toBe('booting');
    s.t = 2500;
    expect(await run(o)).toBe('hung-cooldown');
    s.t = 3000;
    expect(await run(o)).toBe('restarted');
    expect(s.kills).toHaveLength(2);
  });
});

describe('orcha-supervisor.findAgentExe', () => {
  it('picks the newest installed version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcha-tools-'));
    for (const v of ['3.3.9', '3.3.63', '3.10.0-bad']) {
      const p = path.join(dir, v, 'resources', 'agent');
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, 'orcha-agent.exe'), '');
    }
    expect(sup.findAgentExe(dir)).toBe(path.join(dir, '3.3.63', 'resources', 'agent', 'orcha-agent.exe'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
