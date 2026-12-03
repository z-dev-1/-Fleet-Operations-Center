// tests/relay-quick-init.test.js — AC32: requiring src/orcha/relay.js with a
// saved aiPreference:'quick' has no Quick side effects (no warm, no idleCheck);
// a later setPreference('quick') from Settings warms once. The Quick lane is
// replaced through the require.cache injectFake pattern (tests/aap-escalation-ipc.test.js),
// never vi.mock / vi.resetModules, because those do not reach require() in src/.
import { describe, it, expect, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

const tmpDir = path.join(os.tmpdir(), 'relay-quick-init-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const paths = require('../src/config/paths');
paths.setDataDir(tmpDir);
fs.writeFileSync(paths.P.orchaConfig, JSON.stringify({ aiPreference: 'quick' }));

function injectFake(relPath, exportsObj) {
  const resolved = require.resolve(relPath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}

const spyLane = {
  warm: vi.fn(() => Promise.resolve(false)),
  idleCheck: vi.fn(),
  available: vi.fn(() => false),
  availabilityCode: vi.fn(() => 'QUICK_NOT_CONFIGURED'),
  stats: vi.fn(() => ({ state: 'not-configured', configured: false, active: 0, queued: 0 })),
  configure: vi.fn(), ask: vi.fn(), test: vi.fn(), load: vi.fn(() => 0), markState: vi.fn(), reset: vi.fn(),
  reloadTemplate: vi.fn(), connect: vi.fn(), forget: vi.fn(), close: vi.fn(), templateInfo: vi.fn(() => null),
};
const createQuickLane = vi.fn(() => spyLane);

const prevEnv = process.env.FLEET_AI_QUICK;
process.env.FLEET_AI_QUICK = '1'; // Quick enabled, so a wrong init path would warm
const quickLanePath = require.resolve('../src/orcha/quick-lane');
const relayPath = require.resolve('../src/orcha/relay');
const prevQuickLane = require.cache[quickLanePath];
const prevRelay = require.cache[relayPath];
injectFake('../src/orcha/quick-lane', { createQuickLane });
delete require.cache[relayPath];
const relay = require('../src/orcha/relay');
relay.__test__.setVerifyFlags({ mode: 'off' });

afterAll(() => {
  relay.__test__.setVerifyFlags(null);
  relay.__test__.setQuickFlags(null);
  delete require.cache[quickLanePath];
  delete require.cache[relayPath];
  if (prevQuickLane) require.cache[quickLanePath] = prevQuickLane;
  if (prevRelay) require.cache[relayPath] = prevRelay;
  if (prevEnv === undefined) delete process.env.FLEET_AI_QUICK; else process.env.FLEET_AI_QUICK = prevEnv;
});

describe('relay module init with a saved Quick preference (AC32)', () => {
  it('loads the preference without warming or idle-checking the Quick lane', () => {
    expect(createQuickLane).toHaveBeenCalledTimes(1);
    expect(relay.getPreference()).toBe('quick');
    expect(spyLane.warm).toHaveBeenCalledTimes(0);
    expect(spyLane.idleCheck).toHaveBeenCalledTimes(0);
  });
  it('setPreference(x, {init:true}) has no Quick side effects for any x', () => {
    for (const p of relay.VALID_PREFERENCES) relay.setPreference(p, { init: true });
    expect(spyLane.warm).toHaveBeenCalledTimes(0);
    expect(spyLane.idleCheck).toHaveBeenCalledTimes(0);
  });
  it('a later setPreference(quick) from Settings warms once', () => {
    relay.__test__.setQuickFlags({ enabled: true });
    relay.setPreference('quick');
    expect(spyLane.warm).toHaveBeenCalledTimes(1);
    expect(spyLane.idleCheck).toHaveBeenCalledTimes(0);
  });
});
