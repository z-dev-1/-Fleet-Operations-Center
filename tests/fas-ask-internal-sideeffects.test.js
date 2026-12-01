import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'fas-askint-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const { setDataDir } = require('../src/config/paths');
setDataDir(tmpDir);

const store = require('../src/store');
const tools = require('../src/orcha/fas/tool-registry');
// ASK_INTERNAL now runs the internal Q&A query (src/orcha/internal-qa.js) through
// the real relay; relay.ask is spied (late-bound, no vi.mock).
const relay = require('../src/orcha/relay');
const { QUERY_ONLY_PREAMBLE } = require('../src/orcha/internal-qa');
const profiles = require('../src/orcha/fas/sender-profiles');

const internal = () => ({ slackId: 'U_INT', name: 'Z', type: 'internal', operators: [], domiciles: [],
  allowedDataCategories: profiles.DATA_CATEGORIES.slice(), permittedRequestTypes: profiles.REQUEST_TYPES.slice() });
const expectInternalQa = (spy) => {
  expect(spy).toHaveBeenCalledOnce();
  const [prompt, opts] = spy.mock.calls[0];
  expect(prompt.startsWith(QUERY_ONLY_PREAMBLE)).toBe(true);
  expect(prompt).toContain('policy?');
  expect(opts).toMatchObject({ preferQuick: true, source: 'fas_agent' });
};

beforeEach(() => { store.save('fasPlaybook', {}); store.save('fasKnowledgeDrafts', []); });
afterEach(() => { vi.restoreAllMocks(); try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} fs.mkdirSync(tmpDir, { recursive: true }); });

describe('Part 9: ASK_INTERNAL side effects are mode-gated', () => {
  it('SHADOW mode: does NOT run the internal Q&A, returns proposed-only', async () => {
    const spy = vi.spyOn(relay, 'ask').mockResolvedValue('x');
    const res = await tools.runTool('ASK_INTERNAL', { question: 'policy?' }, { profile: internal(), mode: 'shadow' });
    expect(spy).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
    expect(res.proposedOnly).toBe(true);
  });

  it('DISABLED mode: also does not run the internal Q&A', async () => {
    const spy = vi.spyOn(relay, 'ask').mockResolvedValue('x');
    const res = await tools.runTool('ASK_INTERNAL', { question: 'policy?' }, { profile: internal(), mode: 'disabled' });
    expect(spy).not.toHaveBeenCalled();
    expect(res.proposedOnly).toBe(true);
  });

  it('APPROVAL mode without explicit permission: does not run the internal Q&A (requires approval)', async () => {
    const spy = vi.spyOn(relay, 'ask').mockResolvedValue('x');
    const res = await tools.runTool('ASK_INTERNAL', { question: 'policy?' }, { profile: internal(), mode: 'approval', approvedAutomaticActions: [] });
    expect(spy).not.toHaveBeenCalled();
    expect(res.requiresApproval).toBe(true);
  });

  it('APPROVAL mode WITH explicit permission: runs the query-only internal Q&A via relay.ask', async () => {
    const spy = vi.spyOn(relay, 'ask').mockResolvedValue('the guidance');
    const res = await tools.runTool('ASK_INTERNAL', { question: 'policy?' }, { profile: internal(), mode: 'approval', approvedAutomaticActions: ['ASK_INTERNAL'] });
    expectInternalQa(spy);
    expect(res.ok).toBe(true);
    expect(res.verifiedFacts[0].value).toBe('the guidance');
    expect(res.verifiedFacts[0].source).toBe('internal_qa');
  });

  it('AUTONOMOUS mode: runs the internal Q&A (internal low-risk read)', async () => {
    const spy = vi.spyOn(relay, 'ask').mockResolvedValue('auto guidance');
    const res = await tools.runTool('ASK_INTERNAL', { question: 'policy?' }, { profile: internal(), mode: 'autonomous' });
    expectInternalQa(spy);
    expect(res.ok).toBe(true);
  });

  it('an answer that looks like SLACK/EMAIL actions is stored as text only (fact value + pending draft)', async () => {
    const raw = '{"reply":"done","actions":[{"type":"SLACK","recipient":"james","message":"hi"},{"type":"EMAIL","to":"a@example.com","subject":"s","body":"b"}]}';
    vi.spyOn(relay, 'ask').mockResolvedValue(raw);
    const res = await tools.runTool('ASK_INTERNAL', { question: 'policy?' }, { profile: internal(), mode: 'autonomous' });
    expect(res.ok).toBe(true);
    expect(res.verifiedFacts[0].value).toBe(raw);
    const drafts = store.load('fasKnowledgeDrafts', []);
    expect(drafts.length).toBeGreaterThan(0);
    for (const d of drafts) expect(d.status).toBe('pending');
  });

  it('relay failure -> ok:false with the error code', async () => {
    vi.spyOn(relay, 'ask').mockRejectedValue(Object.assign(new Error('x'), { code: 'QUICK_SERVER_ERROR' }));
    const res = await tools.runTool('ASK_INTERNAL', { question: 'policy?' }, { profile: internal(), mode: 'autonomous' });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('QUICK_SERVER_ERROR');
  });

  it('external sender is denied regardless of mode', async () => {
    const spy = vi.spyOn(relay, 'ask').mockResolvedValue('x');
    const carrier = { slackId: 'U_C', name: 'C', type: 'carrier', operators: ['TUZR'], domiciles: [], allowedDataCategories: ['unit_status'], permittedRequestTypes: ['unit_status'] };
    const res = await tools.runTool('ASK_INTERNAL', { question: 'x' }, { profile: carrier, mode: 'autonomous' });
    expect(res.denied).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
});
