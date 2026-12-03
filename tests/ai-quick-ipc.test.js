// tests/ai-quick-ipc.test.js — AC22: the four Quick IPC handlers are
// sender-guarded (fail closed), ignore renderer args and never throw.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { registerQuickIPC } = require('../src/ipc/ai-quick');

const CHANNELS = {
  'ai:test-quick': 'testQuick',
  'ai:quick-connect': 'connectQuick',
  'ai:quick-forget': 'forgetQuick',
  'ai:quick-status': 'quickStatus',
};

function setup(isApp) {
  const handlers = {};
  const fakeHandle = (ch, fn) => { handlers[ch] = fn; };
  const relay = {};
  for (const m of Object.values(CHANNELS)) relay[m] = vi.fn(async () => ({ ok: true, m }));
  const sc = { _isAppSender: vi.fn(isApp) };
  registerQuickIPC(fakeHandle, relay, sc);
  return { handlers, relay, sc };
}

describe('registerQuickIPC', () => {
  it('registers exactly the four Quick channels plus the read-only verify log', () => {
    const { handlers } = setup(() => true);
    expect(Object.keys(handlers).sort()).toEqual([...Object.keys(CHANNELS), 'ai:verify-log'].sort());
  });

  for (const [ch, method] of Object.entries(CHANNELS)) {
    describe(ch, () => {
      it('non-app sender -> NOT_APP_UI, relay not called', async () => {
        const { handlers, relay } = setup(() => false);
        expect(await handlers[ch]({ sender: {} })).toEqual({ ok: false, error: 'NOT_APP_UI' });
        expect(relay[method]).not.toHaveBeenCalled();
      });

      it('throwing _isAppSender fails closed -> NOT_APP_UI', async () => {
        const { handlers, relay } = setup(() => { throw new Error('boom'); });
        expect(await handlers[ch]({})).toEqual({ ok: false, error: 'NOT_APP_UI' });
        expect(relay[method]).not.toHaveBeenCalled();
      });

      it('app sender -> calls relay method once (no args) and returns its result', async () => {
        const { handlers, relay } = setup(() => true);
        const r = await handlers[ch]({ sender: {} }, 'renderer-arg', { x: 1 });
        expect(r).toEqual({ ok: true, m: method });
        expect(relay[method]).toHaveBeenCalledTimes(1);
        expect(relay[method].mock.calls[0]).toEqual([]);
      });

      it('relay throwing {code:X} -> {ok:false, error:X}', async () => {
        const { handlers, relay } = setup(() => true);
        relay[method].mockImplementationOnce(() => { throw { code: 'X' }; });
        expect(await handlers[ch]({})).toEqual({ ok: false, error: 'X' });
        relay[method].mockImplementationOnce(async () => { throw new Error('no code'); });
        expect(await handlers[ch]({})).toEqual({ ok: false, error: 'error' });
      });
    });
  }

  it('src/ipc/ai.js wires registerQuickIPC', () => {
    const src = fs.readFileSync(path.join(path.dirname(require.resolve('../src/ipc/ai.js')), 'ai.js'), 'utf8');
    expect(src).toMatch(/require\('\.\/ai-quick'\)\.registerQuickIPC\(handle, relay, require\('\.\.\/orcha\/awareness\/screen-context'\)\)/);
  });
});
