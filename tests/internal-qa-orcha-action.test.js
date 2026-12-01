// tests/internal-qa-orcha-action.test.js — ASK_INTERNAL from the FAB and Slack
// Just Me goes through relay.ask (internal Q&A, preferQuick, query-only
// preamble), the answer is consumed as text only, and nothing is sent: the
// Slack / email / OWA send functions are fakes that must never be called.
// Real src/ipc/ai.js through tests/helpers/orcha-action-harness.cjs (require.cache
// fakes, no vi.mock).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'iq-orcha-action-' + process.pid);
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const { install, ROOT } = require('./helpers/orcha-action-harness.cjs');
const { QUERY_ONLY_PREAMBLE } = require('../src/orcha/internal-qa');

const Q = 'Who approves 30k estimates?';
const MODEL = JSON.stringify({ reply: 'one sec', actions: [{ type: 'ASK_INTERNAL', question: Q }] });
const ACTION_JSON = JSON.stringify({ reply: 'done', actions: [
  { type: 'SLACK', recipient: 'James Mendez', message: 'hi' },
  { type: 'EMAIL', to: 'alice@example.com', subject: 's', body: 'b' },
] });

let h, send;
function setup(internalAnswer) {
  const fn = () => vi.fn(async () => ({ ok: true }));
  send = {
    slack: { sendSlackMessage: fn(), sendToChannel: fn(), sendBlocksToChannel: fn(), openConversation: vi.fn(async () => 'D1'),
      checkLiveAuth: vi.fn(async () => ({ authenticated: true, userId: 'U1' })), readMessages: vi.fn(async () => []), readDMs: vi.fn(async () => []),
      uploadFileToChannel: fn(), processAutoReplies: fn() },
    email: { sendFleetEmail: fn() },
    owa: { sendViaOwa: fn() },
    record: vi.fn(),
  };
  h = install({ fakes: {
    'src/scrapers/slack_send': send.slack,
    'src/scrapers/email_sender': send.email,
    'src/scrapers/owa-mailer': send.owa,
    'src/orcha/awareness/action-log': { fromTimeline: () => null, fromConfirmSend: () => null, record: send.record },
    'src/orcha/repair-history': { addEvent: vi.fn() },
  } });
  h.setRelay(async (p, o) => (o && o.source === 'internal_qa' ? internalAnswer : MODEL));
  return h;
}
function noSends() {
  for (const group of [send.slack, send.email, send.owa]) {
    for (const [name, f] of Object.entries(group)) expect(f, name).not.toHaveBeenCalled();
  }
  expect(send.record).not.toHaveBeenCalled();
}
const iqCalls = () => h.relayCalls.filter((c) => c.opts && c.opts.source === 'internal_qa');

beforeEach(() => { vi.setSystemTime(new Date(2026, 10, 4, 9, 0, 0)); });
afterEach(() => { if (h) h.restore(); h = null; vi.useRealTimers(); });

// The first case loads the real ai.js cold; allow for a busy full-suite run.
describe('ASK_INTERNAL -> relay internal Q&A (FAB, Slack Just Me)', { timeout: 30000 }, () => {
  for (const source of ['fab', 'slack-justme']) {
    it(source + ': one relay call with the query-only preamble and preferQuick; reply is the Quick text; nothing sent', async () => {
      setup('L4H Leadership approves $30k+ powered estimates.');
      const r = await h.ai.processOrchaAction('who approves 30k est? ask quick', { requestId: 'rq1', source });
      expect(h.relayCalls).toHaveLength(2);
      const iq = iqCalls();
      expect(iq).toHaveLength(1);
      expect(iq[0].prompt.startsWith(QUERY_ONLY_PREAMBLE)).toBe(true);
      expect(iq[0].prompt).toContain(Q);
      expect(iq[0].opts).toMatchObject({ preferQuick: true, source: 'internal_qa', requestId: 'rq1:iq' });
      expect('isolated' in iq[0].opts).toBe(false);
      expect(r).toEqual({ ok: true, text: 'L4H Leadership approves $30k+ powered estimates.', action: 'internal', source: 'internal_qa' });
      noSends();
    });
  }
  it('an answer that looks like SLACK/EMAIL actions is returned as text only: no confirm, no saves, no sends', async () => {
    setup(ACTION_JSON);
    const r = await h.ai.processOrchaAction('ask quick who owns PM', { requestId: 'rq2', source: 'fab' });
    expect(r.ok).toBe(true);
    expect(r.action).toBe('internal');
    expect(r.text).toBe(ACTION_JSON);
    expect(r.pendingConfirm === undefined || (Array.isArray(r.pendingConfirm) && r.pendingConfirm.length === 0)).toBe(true);
    expect(h.savesOf('notesStore')).toEqual([]);
    expect(h.savesOf('pins')).toEqual([]);
    noSends();
  });
  it('Quick / relay failure -> an apology reply naming Quick, still nothing sent', async () => {
    setup(null);
    h.setRelay(async (p, o) => { if (o && o.source === 'internal_qa') throw Object.assign(new Error('x'), { code: 'QUICK_SERVER_ERROR' }); return MODEL; });
    const r = await h.ai.processOrchaAction('ask quick', { requestId: 'rq3', source: 'fab' });
    expect(r.action).toBe('internal');
    expect(r.text).toContain('Quick');
    expect(r.text).toContain('QUICK_SERVER_ERROR');
    noSends();
  });
});

describe('every former askInternal caller uses internal-qa', () => {
  function walk(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, out); }
      else if (/\.(c|m)?js$/.test(e.name)) out.push(p);
    }
    return out;
  }
  it('no src/ or renderer/ file calls askInternal( or requires ask-internal, except the auto-reply constant import', () => {
    const hits = [];
    for (const f of [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'renderer', 'src'))]) {
      const rel = path.relative(ROOT, f).replace(/\\/g, '/');
      const text = fs.readFileSync(f, 'utf8');
      if (/\baskInternal\s*\(/.test(text)) hits.push(rel + ': askInternal(');
      if (/require\(\s*['"][./]*(?:orcha\/)?ask-internal['"]\s*\)/.test(text) && rel !== 'src/scrapers/slack_dm_autoreply.js') hits.push(rel + ': require ask-internal');
    }
    expect(hits).toEqual([]);
  }, 60000);
  it('src/ipc/ai.js and src/orcha/fas/tool-registry.js use internal-qa', () => {
    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    expect(read('src/ipc/ai.js')).toContain("require('../orcha/internal-qa')");
    expect(read('src/orcha/fas/tool-registry.js')).toContain("require('../internal-qa')");
  });
});
