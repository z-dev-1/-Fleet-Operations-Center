// tests/verify-log-store.test.js -- persisted verify log ring, counter and the registered store key.
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const V = require('../src/orcha/verify');
const store = require('../src/store');

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
function memStore() {
  const m = new Map();
  return { load: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : d), save: vi.fn((k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); }), m };
}
function mk(script, st) {
  const s = st || memStore();
  const q = script.slice();
  const ask = async (p, o) => { o.__laneOut.via = 'quick'; return q.length ? q.shift() : 'VERDICT: OK'; };
  const v = V.createVerifier({ ask, quickWinnable: () => true, now: Date.now, logger: quietLogger, store: s, knownUnitIds: () => new Set() });
  return { v, s };
}
const target = (extra) => V.normalizeVerifyOpts(Object.assign({ kind: 'fleet-chat' }, extra || {}), 'x', { sourceTable: false });
const run = (v, draft, tgt) => v.run({ prompt: 'P', draft, target: tgt || target(), parent: { source: 'fleet_chat', requestId: 'r', via: 'quick', priority: 'normal' } });

describe('aiVerifyLog store key', () => {
  it('is registered in REGISTRY', () => {
    expect(typeof store.REGISTRY.aiVerifyLog).toBe('function');
  });
});

describe('verify log ring', () => {
  it('an ok verdict still writes an entry without before/after', async () => {
    const { v, s } = mk(['VERDICT: OK']);
    await run(v, 'text');
    v.flush();
    const saved = s.m.get('aiVerifyLog');
    expect(saved.entries).toHaveLength(1);
    expect(saved.entries[0]).toMatchObject({ verdict: 'ok', badge: 'checked', kind: 'fleet-chat', source: 'fleet_chat' });
    expect(saved.entries[0].before).toBeUndefined();
    expect(saved.entries[0].after).toBeUndefined();
  });

  it('corrected entries keep scrubbed before/after capped at 600 chars', async () => {
    const long = 'a'.repeat(2000) + ' Bearer abcdefghijklmnop';
    const { v, s } = mk(['VERDICT: CORRECTED\nCORRECTED ANSWER:\n' + 'b'.repeat(2000), 'VERDICT: OK']);
    await run(v, long);
    v.flush();
    const e = s.m.get('aiVerifyLog').entries[0];
    expect(e.verdict).toBe('corrected');
    expect(e.before.length).toBeLessThanOrEqual(600);
    expect(e.after.length).toBeLessThanOrEqual(600);
    expect(JSON.stringify(e)).not.toContain('abcdefghijklmnop');
  });

  it('the ring never exceeds 300 and counts.today is independent of eviction', async () => {
    const { v, s } = mk([]);
    for (let i = 0; i < 310; i++) await run(v, 'text ' + i);
    const log = v.readLog({ limit: 100 });
    expect(log.total).toBe(300);
    expect(log.entries).toHaveLength(100);
    expect(log.counts.today.checked).toBe(310);
    expect(log.counts.total).toBe(300);
    v.flush();
    expect(s.m.get('aiVerifyLog').entries).toHaveLength(300);
  });

  it('keeps ref entries over anonymous ones when the ring is full', async () => {
    const { v } = mk([]);
    await run(v, 't', target({ ref: 'fu-1' }));
    for (let i = 0; i < 305; i++) await run(v, 'text ' + i);
    expect(v.readLog({ ref: 'fu-1' }).entries).toHaveLength(1);
  });

  it('reloads the persisted ring and counter', async () => {
    const st = memStore();
    const a = mk([], st);
    await run(a.v, 'one');
    a.v.flush();
    const b = mk([], st);
    const log = b.v.readLog({});
    expect(log.total).toBe(1);
    expect(log.counts.today.checked).toBe(1);
  });

  it('filters by ref, source and kind and bounds limit', async () => {
    const { v } = mk([]);
    await run(v, 'a', target({ ref: 'r1' }));
    await run(v, 'b');
    expect(v.readLog({ ref: 'r1' }).entries).toHaveLength(1);
    expect(v.readLog({ source: 'nope' }).entries).toHaveLength(0);
    expect(v.readLog({ kind: 'fleet-chat' }).entries).toHaveLength(2);
    expect(v.readLog({ limit: 1 }).entries).toHaveLength(1);
  });

  it('store failures never affect the answer', async () => {
    const bad = { load: () => { throw new Error('io'); }, save: () => { throw new Error('io'); } };
    const { v } = mk([], bad);
    const r = await run(v, 'text');
    v.flush();
    expect(r.text).toBe('text');
    expect(r.meta.badge).toBe('checked');
  });
});
