// tests/ai-verify-ipc.test.js -- ai:verify-log: app-sender guard, argument validation, never throws.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { registerQuickIPC, vlogQuery } = require('../src/ipc/ai-quick');

function setup(isApp, verifyLog) {
  const handlers = {};
  const relay = { verifyLog: verifyLog || vi.fn(() => ({ ok: true, mode: 'important', counts: { today: { checked: 1, corrected: 0, unverified: 0 }, total: 1 }, total: 1, entries: [], heldTicks: 0 })) };
  registerQuickIPC((ch, fn) => { handlers[ch] = fn; }, relay, { _isAppSender: vi.fn(isApp) });
  return { h: handlers['ai:verify-log'], relay };
}

describe('ai:verify-log', () => {
  it('non-app sender is rejected and the relay is not called', async () => {
    const { h, relay } = setup(() => false);
    expect(await h({}, { limit: 5 })).toEqual({ ok: false, error: 'NOT_APP_UI' });
    expect(relay.verifyLog).not.toHaveBeenCalled();
  });
  it('a throwing sender check fails closed', async () => {
    const { h } = setup(() => { throw new Error('x'); });
    expect(await h({}, {})).toEqual({ ok: false, error: 'NOT_APP_UI' });
  });
  it('app sender: validated query is passed, result returned', async () => {
    const { h, relay } = setup(() => true);
    const r = await h({}, { limit: 20, ref: 'fu-1', source: 'autopilot-followup', kind: 'followup-suggest', sinceMs: 5, evil: 1 });
    expect(r.ok).toBe(true);
    expect(relay.verifyLog).toHaveBeenCalledWith({ limit: 20, ref: 'fu-1', source: 'autopilot-followup', kind: 'followup-suggest', sinceMs: 5 });
  });
  it('bad arguments fall back to defaults and never throw', async () => {
    for (const bad of [undefined, null, 5, 'x', [], { limit: 0 }, { limit: 101 }, { limit: 'a' }, { ref: 'bad ref!' }, { source: {} }, { kind: '../x' }, { sinceMs: -1 }, { sinceMs: NaN }]) {
      expect(vlogQuery(bad)).toEqual({ limit: 50 });
      const { h } = setup(() => true);
      expect((await h({}, bad)).ok).toBe(true);
    }
  });
  it('a throwing relay becomes {ok:false}', async () => {
    const { h } = setup(() => true, () => { throw Object.assign(new Error('x'), { code: 'BOOM' }); });
    expect(await h({}, {})).toEqual({ ok: false, error: 'BOOM' });
  });
  it('preload and bridge expose verifyLog', () => {
    const root = path.join(__dirname, '..');
    expect(fs.readFileSync(path.join(root, 'preload.js'), 'utf8')).toContain("ipcRenderer.invoke('ai:verify-log'");
    expect(fs.readFileSync(path.join(root, 'renderer', 'src', 'js', 'bridge.js'), 'utf8')).toContain('window.ai.verifyLog(q)');
  });
});
