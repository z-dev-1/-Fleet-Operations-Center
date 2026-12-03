// tests/verify-orchestrator.test.js -- createVerifier() with a fake ask, fake store and fake clock.
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const V = require('../src/orcha/verify');

const OK = 'VERDICT: OK';
const corrected = (body) => 'VERDICT: CORRECTED\nISSUES:\n- fixed\nCORRECTED ANSWER:\n' + body;
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function memStore() {
  const m = new Map();
  return { load: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : d), save: (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); }, m };
}

// script: array of responses (string) or functions; via: lane reported for each call
function harness(opts) {
  const o = opts || {};
  const script = (o.script || []).slice();
  const calls = [];
  let t = o.startAt || 0;
  const ask = vi.fn(async (prompt, ao) => {
    calls.push({ prompt, opts: ao, at: t });
    if (o.advance) t += o.advance;
    if (ao.__laneOut) ao.__laneOut.via = typeof o.via === 'function' ? o.via(calls.length) : (o.via || 'quick');
    if (o.block) await o.block(calls.length);
    const next = script.length ? script.shift() : OK;
    if (typeof next === 'function') return next(prompt, ao);
    if (next instanceof Error) throw next;
    return next;
  });
  const store = memStore();
  const verifier = V.createVerifier({
    ask, quickWinnable: o.quickWinnable || (() => true), now: () => (o.fakeClock ? t : Date.now()), logger: quietLogger, store,
    knownUnitIds: o.known || (() => new Set()), redact: o.redact, newId: (() => { let n = 0; return () => 'id' + (++n); })(),
  });
  return { verifier, ask, calls, store, setT: (v) => { t = v; }, getT: () => t };
}
const target = (extra) => V.normalizeVerifyOpts(Object.assign({ kind: 'fleet-chat' }, extra || {}), 'fleet_chat', { sourceTable: false });
const parent = (extra) => Object.assign({ source: 'fleet_chat', requestId: 'r1', priority: 'normal', via: 'quick', isolated: false }, extra || {});

describe('verify loop', () => {
  it('ok on the first pass: one critique, checked, draft unchanged', async () => {
    const h = harness({ script: [OK] });
    const r = await h.verifier.run({ prompt: 'P', draft: 'Draft text', target: target(), parent: parent() });
    expect(h.calls).toHaveLength(1);
    expect(r.text).toBe('Draft text');
    expect(r.meta).toMatchObject({ verdict: 'ok', badge: 'checked', passes: 1, hold: false, reason: 'ok' });
  });

  it('corrected then ok: corrected text used, badge corrected, 2 critique calls', async () => {
    const h = harness({ script: [corrected('Better text'), OK] });
    const r = await h.verifier.run({ prompt: 'P', draft: 'Draft text', target: target(), parent: parent() });
    expect(h.calls).toHaveLength(2);
    expect(r.text).toBe('Better text');
    expect(r.meta).toMatchObject({ verdict: 'corrected', badge: 'corrected', passes: 2 });
    expect(h.calls[1].prompt).toContain('Better text');
  });

  it('never makes more than 3 critique calls; cap with corrected last pass is unverified and holds for closed kinds', async () => {
    const h = harness({ script: [corrected('v1'), corrected('v2'), corrected('v3'), corrected('v4')] });
    const closed = V.normalizeVerifyOpts({ kind: 'carrier-briefing' }, 'x', { sourceTable: false });
    const r = await h.verifier.run({ prompt: 'P', draft: 'v0', target: closed, parent: parent() });
    expect(h.calls).toHaveLength(3);
    expect(r.text).toBe('v3');
    expect(r.meta).toMatchObject({ verdict: 'uncertain', badge: 'unverified', hold: true, reason: 'cap', passes: 3 });
  });

  it('cap with an open kind shows the text unverified without hold', async () => {
    const h = harness({ script: ['VERDICT: UNCERTAIN', 'VERDICT: UNCERTAIN', 'VERDICT: UNCERTAIN'] });
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: target(), parent: parent() });
    expect(h.calls).toHaveLength(3);
    expect(r.meta).toMatchObject({ badge: 'unverified', hold: false });
    expect(r.text).toBe('text');
  });

  it('outbound kinds always get a second pass', async () => {
    const h = harness({ script: [OK, OK] });
    const t = V.normalizeVerifyOpts({ kind: 'wr-comment-draft' }, 'x', { sourceTable: false });
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: t, parent: parent() });
    expect(h.calls).toHaveLength(2);
    expect(r.meta.badge).toBe('checked');
  });

  it('critique calls carry the recursion guards and ask Quick', async () => {
    const h = harness({ script: [OK] });
    await h.verifier.run({ prompt: 'P', draft: 'text', target: target(), parent: parent({ requestId: 'abc' }) });
    const c = h.calls[0];
    expect(c.prompt.startsWith(V.CRITIQUE_MARKER)).toBe(true);
    expect(c.opts).toMatchObject({ verify: false, __verifyInternal: true, preferQuick: true, source: 'fleet_chat', requestId: 'abc-v1', priority: 'normal' });
    expect(c.opts.isolated).toBe(false);
    expect(c.opts.__quickOnly).toBeUndefined();
  });

  it('isolated parents get isolated, quick-only critiques with preferQuick only if the parent had it', async () => {
    const h = harness({ script: [OK, OK], via: 'quick/isolated' });
    await h.verifier.run({ prompt: 'P', draft: 'text', target: target(), parent: parent({ isolated: true, via: 'quick/isolated' }) });
    expect(h.calls[0].opts).toMatchObject({ isolated: true, __quickOnly: true });
    expect(h.calls[0].opts.preferQuick).toBeUndefined();
    const h2 = harness({ script: [OK], via: 'quick/isolated' });
    await h2.verifier.run({ prompt: 'P', draft: 'text', target: target(), parent: parent({ isolated: true, preferQuick: true, via: 'quick/isolated' }) });
    expect(h2.calls[0].opts.preferQuick).toBe(true);
  });

  it('never puts opts.verify.evidence into the critique prompt', async () => {
    const h = harness({ script: [OK] });
    await h.verifier.run({ prompt: 'ORIGINAL', draft: 'text', target: target({ evidence: 'EVIDENCE-ONLY-FOR-CODE' }), parent: parent() });
    expect(h.calls[0].prompt).not.toContain('EVIDENCE-ONLY-FOR-CODE');
  });

  it('discards a critique answered by a non-Quick lane (critique-lane)', async () => {
    const h = harness({ script: [corrected('Injected text')], via: 'claude-code' });
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: target(), parent: parent() });
    expect(h.calls).toHaveLength(1);
    expect(r.text).toBe('text');
    expect(r.meta).toMatchObject({ badge: 'unverified', reason: 'critique-lane' });
    expect(r.meta.checks).toContain('critique-via:claude-code');
  });

  it('an isolated parent rejects a critique answered by plain quick', async () => {
    const h = harness({ script: [OK], via: 'quick' });
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: target(), parent: parent({ isolated: true, via: 'quick/isolated' }) });
    expect(r.meta.reason).toBe('critique-lane');
  });

  it('quickWinnable false: no call, critique-lane, hold for closed kinds', async () => {
    const h = harness({ quickWinnable: () => false });
    const closed = V.normalizeVerifyOpts({ kind: 'longdwell-fill' }, 'x', { sourceTable: false });
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: closed, parent: parent() });
    expect(h.ask).not.toHaveBeenCalled();
    expect(r.meta).toMatchObject({ reason: 'critique-lane', hold: true, passes: 0 });
    expect(r.meta.checks).toContain('critique-via:none');
  });

  it('a critique error ends the loop without retry: open keeps text, closed holds', async () => {
    const h = harness({ script: [new Error('boom')] });
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: target(), parent: parent() });
    expect(h.calls).toHaveLength(1);
    expect(r.meta).toMatchObject({ reason: 'error', badge: 'unverified', hold: false });
    const h2 = harness({ script: [new Error('boom')] });
    const closed = V.normalizeVerifyOpts({ kind: 'deep-scan' }, 'x', { sourceTable: false });
    const r2 = await h2.verifier.run({ prompt: 'P', draft: 'text', target: closed, parent: parent() });
    expect(r2.meta.hold).toBe(true);
  });

  it('abort after the draft exists returns the draft with reason aborted', async () => {
    const ac = new AbortController();
    const h = harness({ script: [() => { ac.abort(); return new Promise(() => {}); }] });
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: target(), parent: parent({ signal: ac.signal }) });
    expect(r.text).toBe('text');
    expect(r.meta).toMatchObject({ reason: 'aborted', badge: 'unverified' });
  });

  it('JSON draft: an invalid corrected output keeps the draft (format-fail)', async () => {
    const h = harness({ script: [corrected('not json at all')] });
    const r = await h.verifier.run({ prompt: 'P', draft: '{"a":"x"}', target: target(), parent: parent() });
    expect(r.text).toBe('{"a":"x"}');
    expect(r.meta).toMatchObject({ reason: 'format-fail', badge: 'unverified' });
    expect(h.calls).toHaveLength(1);
  });

  it('JSON draft: a valid correction is used and stays JSON', async () => {
    const h = harness({ script: [corrected('{"a":"y"}'), OK] });
    const r = await h.verifier.run({ prompt: 'P', draft: '{"a":"x"}', target: target(), parent: parent() });
    expect(JSON.parse(r.text)).toEqual({ a: 'y' });
    expect(r.meta.badge).toBe('corrected');
  });

  it('editableKeys: a correction that changes another field is format-fail', async () => {
    const h = harness({ script: [corrected('{"reply":"r2","actions":[1]}')] });
    const t = target({ editableKeys: ['reply'] });
    const r = await h.verifier.run({ prompt: 'P', draft: '{"reply":"r","actions":[]}', target: t, parent: parent() });
    expect(r.text).toBe('{"reply":"r","actions":[]}');
    expect(r.meta.reason).toBe('format-fail');
  });

  it('planner non-final turns are not verified at all', async () => {
    const h = harness();
    const t = V.normalizeVerifyOpts(null, 'autopilot', { sourceTable: true });
    const r = await h.verifier.run({ prompt: 'P', draft: '{"decision":"request_tools","tools":[]}', target: t, parent: parent({ source: 'autopilot' }) });
    expect(h.ask).not.toHaveBeenCalled();
    expect(r.meta).toBe(null);
  });

  it('a hard deterministic hit can never end ok', async () => {
    const h = harness({ script: [OK, OK, OK], known: () => new Set(['T1001']) });
    const r = await h.verifier.run({ prompt: 'P', draft: 'unit B62020 is at the dealer', target: target(), parent: parent() });
    expect(h.calls).toHaveLength(3);
    expect(r.meta).toMatchObject({ verdict: 'uncertain', badge: 'unverified', reason: 'hard-hit' });
    expect(h.calls[0].prompt).toContain('B62020');
  });

  it('carrier output is always redacted, also when unresolved', async () => {
    const redact = (s) => s.replace(/\$[\d,]+/g, '');
    const h = harness({ script: [OK, OK], redact });
    const t = V.normalizeVerifyOpts({ kind: 'carrier-answer', evidence: '$500' }, 'x', { sourceTable: false });
    const r = await h.verifier.run({ prompt: 'P', draft: 'cost $500 done', target: t, parent: parent() });
    expect(r.text).not.toContain('$');
    const h2 = harness({ script: [new Error('x')], redact });
    const r2 = await h2.verifier.run({ prompt: 'P', draft: 'cost $500 done', target: t, parent: parent() });
    expect(r2.text).not.toContain('$');
    expect(r2.meta.badge).toBe('unverified');
  });

  it('a throwing redactor never returns carrier text as checked', async () => {
    const h = harness({ script: [OK, OK], redact: () => { throw new Error('x'); } });
    const t = V.normalizeVerifyOpts({ kind: 'carrier-briefing' }, 'x', { sourceTable: false });
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: t, parent: parent() });
    expect(r.meta).toMatchObject({ badge: 'unverified', hold: true });
  });
});

describe('budget, length, backpressure', () => {
  it('skips when under MIN_REMAINING_MS (skipped-budget)', async () => {
    const h = harness();
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: target(), parent: parent({ timeoutMs: 5000, t0: Date.now() }) });
    expect(h.ask).not.toHaveBeenCalled();
    expect(r.meta).toMatchObject({ reason: 'skipped-budget', verdict: 'skipped', badge: 'unverified' });
  });

  it('skips a draft longer than the critique limit (skipped-too-long)', async () => {
    const h = harness();
    const r = await h.verifier.run({ prompt: 'P', draft: 'x'.repeat(V.MAX_CRITIQUE_CHARS + 1), target: target(), parent: parent() });
    expect(h.ask).not.toHaveBeenCalled();
    expect(r.meta.reason).toBe('skipped-too-long');
  });

  it('fake clock: no critique starts after budget minus 2 s (finding 4)', async () => {
    const timer = 30000 + V.OUTBOUND_VERIFY_EXTRA_MS;
    const h = harness({ fakeClock: true, advance: 12000, script: [OK, OK, OK], startAt: 12000 });
    const t = V.normalizeVerifyOpts({ kind: 'carrier-briefing', budgetMs: timer - 2000 }, 'x', { sourceTable: false });
    const r = await h.verifier.run({ prompt: 'P', draft: 'text', target: t, parent: parent({ t0: 0, timeoutMs: t.budgetMs }) });
    expect(h.calls.length).toBe(2); // 1 base (12 s) + 2 critique calls of 12 s each
    expect(h.calls.every((c) => c.at <= timer - 2000 - V.MIN_REMAINING_MS)).toBe(true);
    expect(r.meta.badge).toBe('checked');
    // a 50 s Quick base leaves too little for the full outbound loop: holds
    const h2 = harness({ fakeClock: true, advance: 30000, script: [OK, OK], startAt: 50000 });
    const r2 = await h2.verifier.run({ prompt: 'P', draft: 'text', target: t, parent: parent({ t0: 0, timeoutMs: t.budgetMs }) });
    expect(r2.meta.hold).toBe(true);
    expect(h2.calls.every((c) => c.at < timer - 2000)).toBe(true);
  });

  it('drops the oldest waiting verification per source beyond the queue cap; high priority bypasses', async () => {
    let open;
    const gate = new Promise((res) => { open = res; });
    const h = harness({ block: () => gate });
    const bg = (n) => h.verifier.run({ prompt: 'P' + n, draft: 'text' + n, target: target(), parent: parent({ source: 'bg_src', priority: 'low', requestId: 'b' + n }) });
    const running = [bg(1), bg(2)];
    await new Promise((r) => setTimeout(r, 10));
    expect(h.ask).toHaveBeenCalledTimes(2);
    const queued = [bg(3), bg(4), bg(5), bg(6)];
    const first = await queued[0];
    expect(first.meta).toMatchObject({ reason: 'skipped-backpressure', badge: 'unverified' });
    expect(h.ask).toHaveBeenCalledTimes(2);
    const hi = h.verifier.run({ prompt: 'H', draft: 'texth', target: target(), parent: parent({ source: 'bg_src', priority: 'high', requestId: 'hi' }) });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.ask).toHaveBeenCalledTimes(3);
    open();
    const all = await Promise.all([...running, ...queued.slice(1), hi]);
    expect(all.every((r) => r.meta.badge === 'checked')).toBe(true);
    expect(h.verifier.stats().running).toBe(0);
  });});
