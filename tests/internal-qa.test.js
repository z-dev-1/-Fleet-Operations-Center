// tests/internal-qa.test.js — src/orcha/internal-qa.js: internal questions go to
// the relay with preferQuick and the query-only preamble; the reply is text only.
// DI fake relay ({ ask: vi.fn() }); no vi.mock.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const iq = require('../src/orcha/internal-qa');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fakeRelay = (impl) => ({ ask: vi.fn(impl || (async () => 'the answer')) });

describe('internal-qa', () => {
  it('QUERY_ONLY_PREAMBLE is the exact query-only text', () => {
    expect(iq.QUERY_ONLY_PREAMBLE).toBe('Search and ANSWER ONLY. Do NOT send any Slack message or email, do NOT take any action or trigger any workflow - only read and report what you find. The app handles all sending.');
    expect(iq.INTERNAL_QA_SOURCE).toBe('internal_qa');
  });
  it('routes through relay.ask with the preamble first, preferQuick and source internal_qa', async () => {
    const relay = fakeRelay();
    const r = await iq.askInternalQuick('  Who approves 30k estimates?  ', { requestId: 'r1' }, { relay });
    expect(r).toEqual({ ok: true, answer: 'the answer' });
    expect(relay.ask).toHaveBeenCalledTimes(1);
    const [prompt, opts] = relay.ask.mock.calls[0];
    expect(prompt.startsWith(iq.QUERY_ONLY_PREAMBLE)).toBe(true);
    expect(prompt).toContain('Who approves 30k estimates?');
    expect(prompt).toBe(iq.buildInternalQaPrompt('Who approves 30k estimates?'));
    expect(opts).toMatchObject({ preferQuick: true, source: 'internal_qa', requestId: 'r1:iq' });
    expect('isolated' in opts).toBe(false);
  });
  it('passes isolated and a caller source through', async () => {
    const relay = fakeRelay();
    await iq.askInternalQuick('q', { isolated: true, redactLog: true }, { relay });
    expect(relay.ask.mock.calls[0][1]).toMatchObject({ isolated: true, preferQuick: true, source: 'internal_qa' });
    await iq.askInternalQuick('q', { source: 'fas_agent' }, { relay });
    expect(relay.ask.mock.calls[1][1]).toMatchObject({ preferQuick: true, source: 'fas_agent' });
  });
  it('a JSON-looking answer with SLACK/EMAIL actions comes back unchanged as text', async () => {
    const raw = '{"reply":"x","actions":[{"type":"SLACK","recipient":"james","message":"hi"}]}';
    const relay = fakeRelay(async () => raw);
    const r = await iq.askInternalQuick('q', {}, { relay });
    expect(r).toEqual({ ok: true, answer: raw });
    expect(typeof r.answer).toBe('string');
  });
  it('empty question -> no relay call', async () => {
    const relay = fakeRelay();
    expect(await iq.askInternalQuick('   ', {}, { relay })).toEqual({ ok: false, error: 'empty question' });
    expect(relay.ask).not.toHaveBeenCalled();
  });
  it('non-string / empty / thrown -> ok:false', async () => {
    expect(await iq.askInternalQuick('q', {}, { relay: fakeRelay(async () => ({ reply: 'x' })) })).toEqual({ ok: false, error: 'empty answer' });
    expect(await iq.askInternalQuick('q', {}, { relay: fakeRelay(async () => '   ') })).toEqual({ ok: false, error: 'empty answer' });
    const err = Object.assign(new Error('boom'), { code: 'QUICK_SERVER_ERROR' });
    expect(await iq.askInternalQuick('q', {}, { relay: fakeRelay(async () => { throw err; }) })).toEqual({ ok: false, error: 'QUICK_SERVER_ERROR' });
    expect(await iq.askInternalQuick('q', {}, { relay: fakeRelay(async () => { throw new Error('nope'); }) })).toEqual({ ok: false, error: 'nope' });
  });
  it('aborted signal rethrows', async () => {
    const ac = new AbortController();
    ac.abort();
    const relay = fakeRelay(async () => { throw new Error('aborted'); });
    await expect(iq.askInternalQuick('q', { signal: ac.signal }, { relay })).rejects.toThrow('aborted');
  });
  it('the module requires no Slack / email send module', () => {
    const text = fs.readFileSync(path.join(ROOT, 'src/orcha/internal-qa.js'), 'utf8');
    const reqs = [...text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    for (const r of reqs) expect(/slack_send|email_sender|owa-mailer|writes\//.test(r), r).toBe(false);
  });
});
