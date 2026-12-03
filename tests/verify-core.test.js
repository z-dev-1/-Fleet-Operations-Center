// tests/verify-core.test.js -- pure helpers of src/orcha/verify.js (Quick verify mode).
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const V = require('../src/orcha/verify');

describe('parseVerdict', () => {
  it('reads ok / corrected / uncertain', () => {
    expect(V.parseVerdict('VERDICT: OK').verdict).toBe('ok');
    const c = V.parseVerdict('VERDICT: CORRECTED\nISSUES:\n- wrong date\nCORRECTED ANSWER:\nFixed text here');
    expect(c.verdict).toBe('corrected');
    expect(c.corrected).toBe('Fixed text here');
    expect(c.issues).toEqual(['wrong date']);
    expect(V.parseVerdict('verdict: uncertain\nISSUES:\n- cannot tell').verdict).toBe('uncertain');
  });
  it('treats corrected without a body, garbage and non-strings as uncertain', () => {
    expect(V.parseVerdict('VERDICT: CORRECTED').verdict).toBe('uncertain');
    expect(V.parseVerdict('blah blah').verdict).toBe('uncertain');
    for (const bad of [null, undefined, 42, {}, '', '   ']) {
      expect(() => V.parseVerdict(bad)).not.toThrow();
      expect(V.parseVerdict(bad).verdict).toBe('uncertain');
    }
  });
  it('accepts the JSON verdict form and fenced bodies', () => {
    const j = V.parseVerdict('{"verdict":"corrected","corrected":"New","issues":["x"]}');
    expect(j).toEqual({ verdict: 'corrected', corrected: 'New', issues: ['x'] });
    const f = V.parseVerdict('VERDICT: CORRECTED\nCORRECTED ANSWER:\n```\nplain\n```', { format: 'text' });
    expect(f.corrected).toBe('plain');
  });
});

describe('format validators', () => {
  it('detects json and text', () => {
    expect(V.detectFormat('{"a":1}')).toBe('json');
    expect(V.detectFormat('```json\n{"a":1}\n```')).toBe('json');
    expect(V.detectFormat('hello')).toBe('text');
  });
  it('keeps JSON shape (keys and value types)', () => {
    const v = V.resolveValidator({}, '{"a":"x","b":2}');
    expect(v('{"a":"y","b":3}').ok).toBe(true);
    expect(v('{"a":"y"}').ok).toBe(false);
    expect(v('{"a":1,"b":2}').ok).toBe(false);
    expect(v('not json').ok).toBe(false);
  });
  it('preserves the draft fence', () => {
    const v = V.resolveValidator({}, '```json\n{"a":"x"}\n```');
    expect(v('{"a":"z"}').text.startsWith('```json')).toBe(true);
  });
  it('rejects JSON for a text draft and empty candidates', () => {
    const v = V.resolveValidator({}, 'plain words');
    expect(v('{"a":1}').ok).toBe(false);
    expect(v('   ').ok).toBe(false);
    expect(v('other words').ok).toBe(true);
  });
  it('editableKeys: only listed paths may change', () => {
    const v = V.resolveValidator({ editableKeys: ['reply'] }, '{"reply":"hi","actions":[{"t":"x"}]}');
    expect(v('{"reply":"hello","actions":[{"t":"x"}]}').ok).toBe(true);
    expect(v('{"reply":"hello","actions":[{"t":"y"}]}').ok).toBe(false);
    expect(v('{"reply":"hello","actions":[],"extra":1}').ok).toBe(false);
    expect(v('{"reply":"","actions":[{"t":"x"}]}').ok).toBe(false);
  });
  it('a throwing caller validator fails the candidate', () => {
    const v = V.resolveValidator({ validate: () => { throw new Error('x'); } }, 'text');
    expect(v('other').ok).toBe(false);
  });
  it('planner: non-final turns are skipped', () => {
    expect(V.plannerTurnSkip('{"decision":"request_tools"}')).toBe(true);
    expect(V.plannerTurnSkip('{"decision":"final","result":{"summary":"s"}}')).toBe(false);
    expect(V.plannerTurnSkip('garbage')).toBe(true);
  });
});

describe('deterministic checks', () => {
  const known = new Set(['T1001', '324040']);
  const run = (text, prompt, extra) => V.runDeterministicChecks(Object.assign({ text, prompt: prompt || '', knownUnitIds: known, now: Date.UTC(2026, 5, 10) }, extra || {}));
  const hard = (r) => r.hits.filter((h) => h.severity === 'hard');

  it('unknown unit after a marker is a hard hit; known or in-evidence is not', () => {
    expect(hard(run('Truck unit B62020 is down')).map((h) => h.value)).toEqual(['B62020']);
    expect(hard(run('unit T1001 is down'))).toEqual([]);
    expect(hard(run('unit B62020 is down', 'evidence: B62020 at dealer'))).toEqual([]);
  });
  it('does not treat ordinary words, bare # or excluded markers as unit IDs (finding 2)', () => {
    expect(hard(run('the unit is at the dealer'))).toEqual([]);
    expect(hard(run('Priority #1 today'))).toEqual([]);
    expect(hard(run('RO# 4455 for unit T1001'))).toEqual([]);
    expect(hard(run('WO# 99887 and PO# 5566 and case # 7788 and part # 1234'))).toEqual([]);
    expect(hard(run('unit #B62020'))).toHaveLength(1);
  });
  it('JSON unit fields count as candidates', () => {
    expect(hard(run('{"unitId":"Z9999","note":"x"}')).map((h) => h.value)).toEqual(['Z9999']);
  });
  it('skips the unit check with an empty known set', () => {
    const r = V.runDeterministicChecks({ text: 'unit B62020', prompt: '', knownUnitIds: new Set() });
    expect(r.hits).toEqual([]);
    expect(r.checks).toContain('unit-ids:skipped');
  });
  it('compares amounts numerically (finding 7)', () => {
    expect(hard(run('Cost is $1,200', 'quote 1200.00'))).toEqual([]);
    expect(hard(run('Cost is $1,250', 'quote 1200.00')).map((h) => h.check)).toEqual(['amount']);
  });
  it('a derived total is soft, not hard', () => {
    const r = run('Total $1,700', 'parts 1200.00 labor 500.00');
    expect(hard(r)).toEqual([]);
    expect(r.hits.some((h) => h.check === 'amount' && h.severity === 'soft')).toBe(true);
  });
  it('dates: near today soft, far and absent hard, present fine', () => {
    expect(hard(run('ETA 2026-06-12'))).toEqual([]);
    expect(run('ETA 2026-06-12').hits.some((h) => h.check === 'date' && h.severity === 'soft')).toBe(true);
    expect(hard(run('ETA 2025-01-05')).map((h) => h.check)).toEqual(['date']);
    expect(hard(run('ETA 2025-01-05', 'due 2025-01-05'))).toEqual([]);
  });
  it('numbers with units are soft only', () => {
    const r = run('down 14 days', 'no numbers');
    expect(hard(r)).toEqual([]);
    expect(r.hits.some((h) => h.check === 'number')).toBe(true);
  });
  it('checks run on the unredacted text, then carrier output is redacted', () => {
    const seen = [];
    const r = V.runDeterministicChecks({
      text: 'Parts $4,210 at Bergey', prompt: 'quote 100', carrier: true, knownUnitIds: new Set(),
      redact: (s) => { seen.push(s); return s.replace(/\$[\d,]+/g, '').replace(/\s+/g, ' '); },
    });
    expect(r.hits.some((h) => h.check === 'amount' && h.severity === 'hard')).toBe(true);
    expect(r.text).not.toMatch(/\$/);
    expect(r.redacted).toBe(true);
    expect(r.checks).toContain('redact');
    expect(seen.length).toBeGreaterThan(0);
  });
  it('redacts JSON string leaves and keeps JSON valid', () => {
    const r = V.runDeterministicChecks({ text: '{"a":"cost $10","n":3}', prompt: '', carrier: true, redact: (s) => s.replace(/\$\d+/g, 'X') });
    expect(JSON.parse(r.text)).toEqual({ a: 'cost X', n: 3 });
  });
  it('reports a redaction failure', () => {
    const r = V.runDeterministicChecks({ text: 'abc', prompt: '', carrier: true, redact: () => { throw new Error('x'); } });
    expect(r.redactFailed).toBe(true);
    expect(r.text).toBe('abc');
  });
});

describe('decideNextPass', () => {
  const d = (o) => V.decideNextPass(Object.assign({ pass: 1, verdict: 'ok', outbound: false, hardHits: 0 }, o));
  it('follows the decision table', () => {
    expect(d({}).next).toBe(false);
    expect(d({ verdict: 'corrected' }).next).toBe(true);
    expect(d({ verdict: 'uncertain' }).next).toBe(true);
    expect(d({ outbound: true }).next).toBe(true);
    expect(d({ hardHits: 1 }).next).toBe(true);
    expect(d({ pass: 2, outbound: true }).next).toBe(false);
    expect(d({ pass: 2, verdict: 'corrected' }).next).toBe(true);
    expect(d({ pass: 3, verdict: 'ok' })).toEqual({ next: false, why: 'ok' });
    expect(d({ pass: 3, verdict: 'corrected' })).toEqual({ next: false, why: 'cap' });
    expect(d({ pass: 3, verdict: 'uncertain' }).next).toBe(false);
    expect(d({ pass: 3, hardHits: 2 }).next).toBe(false);
  });
});

describe('finalizeOutcome', () => {
  const f = (o) => V.finalizeOutcome(Object.assign({ passes: 1, lastVerdict: 'ok', everCorrected: false, hardHits: 0, policy: 'open', reason: 'ok', lastTextValid: true }, o));
  it('ok and corrected resolve', () => {
    expect(f({})).toMatchObject({ verdict: 'ok', badge: 'checked', hold: false });
    expect(f({ everCorrected: true })).toMatchObject({ verdict: 'corrected', badge: 'corrected', hold: false });
  });
  it('unresolved: open/user keep text, closed holds', () => {
    for (const reason of ['timeout', 'error', 'format-fail', 'skipped-budget', 'skipped-backpressure', 'skipped-too-long', 'critique-lane', 'aborted']) {
      expect(f({ reason, passes: 1, lastVerdict: 'uncertain', policy: 'open' })).toMatchObject({ badge: 'unverified', hold: false, reason });
      expect(f({ reason, passes: 1, lastVerdict: 'uncertain', policy: 'user' }).hold).toBe(false);
      expect(f({ reason, passes: 1, lastVerdict: 'uncertain', policy: 'closed' }).hold).toBe(true);
    }
  });
  it('cap end with a corrected last pass is unverified; invalid candidate is not used', () => {
    for (const policy of ['open', 'user', 'closed']) {
      const r = f({ passes: 3, lastVerdict: 'corrected', everCorrected: true, reason: 'cap', policy });
      expect(r).toMatchObject({ verdict: 'uncertain', badge: 'unverified', hold: policy === 'closed' });
    }
    expect(f({ passes: 3, lastVerdict: 'corrected', reason: 'cap', lastTextValid: false }).useLastText).toBe(false);
  });
  it('hard hits never end ok', () => {
    expect(f({ hardHits: 1 })).toMatchObject({ verdict: 'uncertain', badge: 'unverified', reason: 'hard-hit' });
  });
});

describe('ring, counter, scrub', () => {
  it('pushEntry caps and evicts entries without ref first', () => {
    let list = [];
    for (let i = 0; i < 5; i++) list = V.pushEntry(list, { id: 'r' + i, ref: 'x' + i }, 5);
    list = V.pushEntry(list, { id: 'anon' }, 5);
    expect(list).toHaveLength(5);
    expect(list.map((e) => e.id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4']); // anon evicted? new anon is the only one without ref
  });
  it('pushEntry evicts the oldest overall when every entry has a ref', () => {
    let list = [];
    for (let i = 0; i < 6; i++) list = V.pushEntry(list, { id: 'e' + i, ref: 'r' }, 5);
    expect(list.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
  });
  it('is bounded at LOG_CAP', () => {
    let list = [];
    for (let i = 0; i < 400; i++) list = V.pushEntry(list, { id: i });
    expect(list).toHaveLength(300);
  });
  it('bumpCounter increments and resets on a new local day', () => {
    const t = new Date(2026, 5, 10, 12).getTime();
    let c = V.bumpCounter(null, 'checked', t);
    c = V.bumpCounter(c, 'corrected', t);
    c = V.bumpCounter(c, null, t);
    expect(c).toMatchObject({ checked: 1, corrected: 1, unverified: 0 });
    const next = V.bumpCounter(c, 'unverified', t + 86400000);
    expect(next).toMatchObject({ checked: 0, corrected: 0, unverified: 1 });
  });
  it('scrub strips tokens and caps length', () => {
    const s = V.scrub('hi Bearer abcdefghijklmnop and AKIAABCDEFGHIJKLMNOP and xoxb-123456-abcdef token=supersecretvalue');
    expect(s).not.toMatch(/abcdefghijklmnop|AKIAABCDEFGHIJKLMNOP|xoxb-|supersecretvalue/);
    expect(V.scrub('a'.repeat(2000)).length).toBeLessThanOrEqual(600);
  });
});

describe('options and tables', () => {
  it('verifyOptsFor tolerates falsy relays and missing verifyOpts', () => {
    expect(V.verifyOptsFor(null, 'x', {})).toEqual({});
    expect(V.verifyOptsFor({}, 'x', {})).toEqual({});
    expect(V.verifyOptsFor({ quickRoutable: () => true }, 'x', {})).toEqual({});
    expect(V.verifyOptsFor({ verifyOpts: () => 5 }, 'x', {})).toEqual({});
    expect(V.verifyOptsFor({ verifyOpts: () => { throw new Error('x'); } }, 'x', {})).toEqual({});
    expect(V.verifyOptsFor({ verifyOpts: (k) => ({ verify: { kind: k } }) }, 'k', {})).toEqual({ verify: { kind: 'k' } });
  });
  it('SOURCE_KINDS has no email_intel and no orcha_action entries', () => {
    expect(Object.keys(V.SOURCE_KINDS)).not.toContain('email_intel');
    expect(Object.keys(V.SOURCE_KINDS).some((k) => k.startsWith('orcha_action'))).toBe(false);
    expect(V.SKIP_SOURCE_PREFIXES.includes('orcha_action:')).toBe(false);
  });
  it('every SOURCE_KINDS value is a known kind', () => {
    for (const k of Object.values(V.SOURCE_KINDS)) expect(V.KINDS[k]).toBeTruthy();
  });
  it('caller fields cannot relax a closed or carrier kind', () => {
    const t = V.normalizeVerifyOpts({ kind: 'carrier-briefing', failClosed: false, carrier: false, outbound: false }, 'x');
    expect(t).toMatchObject({ failClosed: true, carrier: true, outbound: true });
  });
  it('invalid editableKeys skip the call with format-fail; bad ref and budget are dropped', () => {
    expect(V.normalizeVerifyOpts({ kind: 'ui-draft', editableKeys: ['a b'] }, 'x').skipReason).toBe('format-fail');
    const t = V.normalizeVerifyOpts({ kind: 'ui-draft', ref: 'bad ref!', budgetMs: 5 }, 'x');
    expect(t.ref).toBe(null);
    expect(t.budgetMs).toBe(null);
  });
  it('resolveVerifyTarget gates by mode, skip list and internal flags', () => {
    const r = (o, m, f) => V.resolveVerifyTarget(o, m, f);
    expect(r({ source: 'fleet_chat' }, 'off', { sourceTable: true })).toBe(null);
    expect(r({ source: 'fleet_chat' }, 'important', { sourceTable: true }).kind).toBe('fleet-chat');
    expect(r({ source: 'fleet_chat' }, 'important', { sourceTable: false })).toBe(null);
    expect(r({ source: 'nothing' }, 'important', { sourceTable: true })).toBe(null);
    expect(r({ source: 'nothing' }, 'everything', { sourceTable: true }).kind).toBe('generic');
    expect(r({ source: 'slack_directed_gate' }, 'everything', { sourceTable: true })).toBe(null);
    expect(r({ source: 'fleet_chat', verify: false }, 'everything', { sourceTable: true })).toBe(null);
    expect(r({ source: 'x', __verifyInternal: true }, 'everything')).toBe(null);
    expect(r({ source: 'nothing', verify: { kind: 'ui-draft' } }, 'important', { sourceTable: false }).kind).toBe('ui-draft');
    expect(r({ source: 'nothing', verify: { kind: 'ui-generic' } }, 'important', { sourceTable: false })).toBe(null);
    expect(r({ source: 'nothing', verify: { kind: 'ui-generic' } }, 'everything', { sourceTable: false }).kind).toBe('ui-generic');
    expect(r({ source: 'email_intel' }, 'important', { sourceTable: true })).toBe(null);
  });
  it('closedCallerTimer extends only when verify is wanted and Quick is winnable (findings 3 and 4)', () => {
    const relay = (mode, win) => ({ verifyMode: () => mode, quickWinnable: () => win });
    expect(V.closedCallerTimer(relay('important', true), 30000, 's')).toEqual({ timeoutMs: 75000, budgetMs: 73000, verified: true });
    expect(V.closedCallerTimer(relay('off', true), 30000, 's')).toEqual({ timeoutMs: 30000, budgetMs: null, verified: false });
    expect(V.closedCallerTimer(relay('important', false), 30000, 's').verified).toBe(false);
    expect(V.closedCallerTimer({}, 30000, 's').timeoutMs).toBe(30000);
    expect(V.OUTBOUND_VERIFY_EXTRA_MS).toBe(45000);
    expect(V.VERIFY_EXTRA_MS).toBe(60000);
    expect(V.HANDLER_VERIFY_BUDGET_MS).toBe(85000);
  });
  it('holdFromReason', () => {
    expect(V.holdFromReason({ ok: false, error: 'verify-hold' })).toBe(true);
    expect(V.holdFromReason({ ok: false, error: 'x' })).toBe(false);
    expect(V.holdFromReason(null)).toBe(false);
  });
  it('buildCritiquePrompt starts with the marker and holds no evidence beyond the original prompt', () => {
    const p = V.buildCritiquePrompt({ originalPrompt: 'ORIG', draft: 'DRAFT', kind: 'x', format: 'text', carrier: true, outbound: true,
      hits: [{ check: 'amount', value: '$5', severity: 'hard' }], evidence: 'SECRET-EVIDENCE' });
    expect(p.startsWith(V.CRITIQUE_MARKER)).toBe(true);
    expect(p).toContain('ORIG');
    expect(p).toContain('DRAFT');
    expect(p).not.toContain('SECRET-EVIDENCE');
    expect(p).toContain('$5');
  });
});
