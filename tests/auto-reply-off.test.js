// tests/auto-reply-off.test.js — per-contact auto-reply switch (DESIGN 10.6, AC-24).
// Drives the REAL DM engine (pollDMAutoReplyOnce) and the REAL channel watch (pollChannelsOnce) with the REAL store,
// Contact Book and durable claim ledger in a temp data dir. Slack I/O, the AI relay and the FAS runner are require.cache
// fakes (pattern of tests/slack-inbound-pipeline.test.js and tests/slack-channel-watch-claims.test.js). No network.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'auto-reply-off-' + Date.now() + '-' + Math.random().toString(36).slice(2));
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);

const store = require('../src/store');
const contactBook = require('../src/services/contact-book');
const claim = require('../src/orcha/fas/inbound-claim');
const off = require('../src/orcha/fas/auto-reply-off');
const profiles = require('../src/orcha/fas/sender-profiles');
// The REAL runner and its REAL config module, captured before the engines get fakes.
const realFasConfig = require('../src/orcha/fas/config');
const realRunner = require('../src/orcha/fas/runner');
const { registerPeopleHandlers } = require('../src/ipc/people');

const handlers = {};
registerPeopleHandlers({}, { handle: (ch, fn) => { handlers[ch] = fn; } });
const call = (ch, arg) => handlers[ch]({}, arg);

function injectFake(relPath, exportsObj) {
  const resolved = require.resolve(relPath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}

const ME = 'UME';
const OFF_ID = 'U_OFF';
const ON_ID = 'U_ON';
let S;
function resetState() {
  S = { dms: [], messages: {}, threads: {}, sent: [], fasCfg: { enabled: true, mode: 'approval' }, runnerCalls: 0, asks: 0, pmHandled: 0 };
}
resetState();

injectFake('../src/scrapers/slack_send', {
  checkLiveAuth: async () => ({ authenticated: true, userId: ME, user: 'me' }),
  listOpenDMs: async () => S.dms,
  readMessages: async (channelId) => (S.messages[channelId] || []).slice(),
  readThreadReplies: async (channelId, parentTs) => (S.threads[channelId + ':' + parentTs] || []).slice(),
  sendToChannel: async (channelId, text, threadTs) => { S.sent.push({ channelId, text, threadTs }); return { ts: 'R' + S.sent.length }; },
  resolveUserName: async (id) => 'Name ' + id,
  downloadFileContent: async () => null,
  uploadFileToChannel: async () => ({}),
  downloadFileBuffer: async () => null,
});
const runnerFake = {
  handleInbound: async () => { S.runnerCalls++; return { mode: 'approval', letLegacyReply: false, outcome: 'no-reply', decision: { reasonCode: 'CONTROL' }, actionOutcomes: [] }; },
  _queueManualReview: () => {},
};
injectFake('../src/orcha/fas/runner', runnerFake);
injectFake('../src/ai/core', { handleInbound: (i, d) => runnerFake.handleInbound(i, d) });
injectFake('../src/orcha/fas/config', { get: () => S.fasCfg });
injectFake('../src/orcha/fas/shadow', { runShadow: () => {} });
injectFake('../src/slack/gateway', {
  buildRunnerInput: (raw, extra) => ({ engine: raw.engine, channelId: raw.conv.channelId, ts: raw.message.ts, text: raw.message.text, slackId: raw.message.userId, ...extra }),
});
injectFake('../src/orcha/relay', {
  ask: async () => { S.asks++; return JSON.stringify({ inScope: true, reply: 'legacy answer', category: null, title: 't' }); },
  askWithTimeout: async () => { S.asks++; return JSON.stringify({ inScope: true, reply: 'legacy answer', category: null, title: 't' }); },
  runWithTimeout: async () => ({ text: 'YES' }),
});
injectFake('../src/orcha/ai-context', { buildFleetContext: () => '' });
injectFake('../src/scrapers/orcha_ws', { askOrcha: async () => ({ text: '' }) });
injectFake('../src/scrapers/ready_pickup_notify', { handleReadyReplies: async () => {} });
injectFake('../src/scrapers/slack_justme_channel', { channelMode: (ch) => ch.replyMode });
injectFake('../src/scrapers/pm_alert_reply', {
  resolveOperatorEntry: () => null, looksLikeAlert: () => true, isTaggedIn: () => true,
  handleTaggedPmAlert: async () => { S.pmHandled++; return { handled: true, reply: 'ack', replyTs: 'PM1', assetId: 'A1', matched: false }; },
});

const inbound = require('../src/scrapers/slack_inbound_support');

async function loadDm() {
  delete require.cache[require.resolve('../src/scrapers/slack_dm_autoreply.js')];
  return import('../src/scrapers/slack_dm_autoreply.js?t=' + Date.now() + Math.random());
}
function loadWatch() {
  delete require.cache[require.resolve('../src/scrapers/slack_channel_watch.js')];
  return require('../src/scrapers/slack_channel_watch.js');
}

const nowTs = (offsetSec) => String((Date.now() / 1000 + (offsetSec || 0)).toFixed(6));
const contactOf = (slackId) => store.load('contacts', []).find((c) => c.slackId === slackId);
const dmLog = () => store.load('slackDMReplies', []);
const chLog = () => store.load('slackChannelReplies', []);
const ledger = () => store.load('fasInboundClaims', {}) || {};
const ORIG_CLAIMS = process.env.FLEET_COMMS_CHANNEL_CLAIMS;

function seedContacts() {
  store.save('contacts', [
    { id: 'c-off', slackId: OFF_ID, name: 'Off Person', identityType: 'carrier', enabled: true, autoReply: 'off' },
    { id: 'c-on', slackId: ON_ID, name: 'On Person', identityType: 'carrier', enabled: true, autoReply: 'on' },
  ]);
}

beforeEach(() => {
  resetState();
  seedContacts();
  for (const k of ['contactAuditLog', 'slackDMReplies', 'slackChannelReplies', 'slackDMThreadReplyCount', 'slackMentionThreads']) store.save(k, k === 'slackMentionThreads' ? {} : []);
  store.save('fasInboundClaims', {});
  store.save('slackInboundLifecycle', []);
  delete process.env.FLEET_COMMS_CHANNEL_CLAIMS;
});
afterAll(() => {
  if (ORIG_CLAIMS === undefined) delete process.env.FLEET_COMMS_CHANNEL_CLAIMS; else process.env.FLEET_COMMS_CHANNEL_CLAIMS = ORIG_CLAIMS;
  try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {}
});

// ── DM engine ────────────────────────────────────────────────────────────
function dmSetup(userId, text, extra) {
  const ts = nowTs(-5);
  S.dms = [{ channelId: 'D1', name: 'Pat', isGroup: false }];
  S.messages.D1 = [{ userId, ts, text: text || 'where is unit 42?' }];
  store.save('slackDMAutoReplyConfig', Object.assign({ enabled: true, threads: { D1: { lastSeenTs: nowTs(-100), name: 'Pat', isGroup: false } } }, extra || {}));
  return ts;
}

describe('DM engine', () => {
  it('Off: no reply, no runner call, a manual_reply_needed entry, terminal-silence claim, watermark advanced', async () => {
    const ts = dmSetup(OFF_ID);
    const engine = await loadDm();
    await engine.pollDMAutoReplyOnce(() => {});
    expect(S.sent).toEqual([]);
    expect(S.runnerCalls).toBe(0);
    expect(S.asks).toBe(0);
    const e = dmLog().find((x) => x.id === 'D1:' + ts);
    expect(e).toMatchObject({ status: 'manual_reply_needed', senderId: OFF_ID, channelId: 'D1', title: 'Auto-reply off' });
    const c = ledger()[claim.claimKey('D1', ts, null)];
    expect(c).toMatchObject({ status: 'delivered', deliveredTs: 'no-reply:AUTO_REPLY_OFF' });
    expect(store.load('slackDMAutoReplyConfig').threads.D1.lastSeenTs).toBe(ts);
    expect(store.load('slackInboundLifecycle', []).some((r) => r.stage === 'skipped' && r.reason === 'auto_reply_off')).toBe(true);
  });

  it('Off blocks the legacy path too (FAS disabled): no AI call, no send', async () => {
    S.fasCfg = { enabled: false, mode: 'disabled' };
    dmSetup(OFF_ID);
    const engine = await loadDm();
    await engine.pollDMAutoReplyOnce(() => {});
    expect(S.sent).toEqual([]);
    expect(S.asks).toBe(0);
    expect(dmLog().some((x) => x.status === 'manual_reply_needed')).toBe(true);
  });

  it('On and absent are unchanged: the runner is called and nothing is logged as manual', async () => {
    dmSetup(ON_ID);
    const engine = await loadDm();
    await engine.pollDMAutoReplyOnce(() => {});
    expect(S.runnerCalls).toBe(1);
    expect(dmLog().some((x) => x.status === 'manual_reply_needed')).toBe(false);
    store.save('contacts', [{ id: 'c-x', slackId: 'U_NOKEY', name: 'No Key', identityType: 'carrier', enabled: true }]);
    store.save('fasInboundClaims', {});
    S.runnerCalls = 0;
    dmSetup('U_NOKEY');
    await (await loadDm()).pollDMAutoReplyOnce(() => {});
    expect(S.runnerCalls).toBe(1);
  });

  it('the global switch wins: with auto-reply disabled the engine does nothing at all', async () => {
    dmSetup(OFF_ID, 'hi', { enabled: false });
    const engine = await loadDm();
    await engine.pollDMAutoReplyOnce(() => {});
    expect(S.sent).toEqual([]);
    expect(S.runnerCalls).toBe(0);
    expect(dmLog()).toEqual([]);
    expect(ledger()).toEqual({});
  });

  it('a thread reply from an Off contact is logged for a manual reply and never answered', async () => {
    const parentTs = nowTs(-100);
    const replyTs = nowTs(-5);
    S.dms = [{ channelId: 'D3', name: 'Pat', isGroup: false }];
    S.messages.D3 = [{ userId: ME, ts: parentTs, text: 'my question', replyCount: 1 }];
    S.threads['D3:' + parentTs] = [{ userId: ME, ts: parentTs, text: 'my question' }];
    store.save('slackDMAutoReplyConfig', { enabled: true, threads: { D3: { lastSeenTs: parentTs, name: 'Pat', isGroup: false } } });
    const engine = await loadDm();
    await engine.pollDMAutoReplyOnce(() => {});   // baseline
    S.messages.D3 = [{ userId: ME, ts: parentTs, text: 'my question', replyCount: 2 }];
    S.threads['D3:' + parentTs] = [{ userId: ME, ts: parentTs, text: 'my question' }, { userId: OFF_ID, ts: replyTs, text: 'any update?' }];
    await engine.pollDMAutoReplyOnce(() => {});
    expect(S.sent).toEqual([]);
    expect(S.runnerCalls).toBe(0);
    expect(dmLog().find((x) => x.id === 'D3:' + replyTs)).toMatchObject({ status: 'manual_reply_needed', senderId: OFF_ID, threadTs: parentTs });
  });
});

// ── Channel watch ────────────────────────────────────────────────────────
const CH = 'C1';
const BASE = '1000.000000';
const TS = '1001.000100';
function watchSetup(userId, over) {
  store.save('slackChannelWatchConfig', { enabled: true, replyMode: 'mentions',
    channels: [Object.assign({ id: CH, name: 'partner-a', enabled: true, replyMode: 'mentions', pmAlertAutoReply: false, lastSeenTs: BASE }, over || {})] });
  S.messages[CH] = [{ ts: TS, text: `<@${ME}> where is unit 42?`, userId, threadTs: null }];
}
const lastSeen = () => store.load('slackChannelWatchConfig').channels[0].lastSeenTs;

describe('channel watch', () => {
  it('Off (claims on): no reply, no runner call, entry with senderId, terminal-silence claim, watermark advanced', async () => {
    process.env.FLEET_COMMS_CHANNEL_CLAIMS = '1';
    watchSetup(OFF_ID);
    await loadWatch().pollChannelsOnce(() => {});
    expect(S.sent).toEqual([]);
    expect(S.runnerCalls).toBe(0);
    expect(S.asks).toBe(0);
    const e = chLog().find((x) => x.id === CH + ':' + TS);
    expect(e).toMatchObject({ status: 'manual_reply_needed', senderId: OFF_ID, channelId: CH, wasMentioned: true });
    expect(ledger()[claim.claimKey(CH, TS, null)]).toMatchObject({ status: 'delivered', deliveredTs: 'no-reply:AUTO_REPLY_OFF' });
    expect(lastSeen()).toBe(TS);
  });

  it('Off (claims off): same outcome without touching the ledger', async () => {
    watchSetup(OFF_ID);
    await loadWatch().pollChannelsOnce(() => {});
    expect(S.sent).toEqual([]);
    expect(S.runnerCalls).toBe(0);
    expect(chLog().filter((x) => x.status === 'manual_reply_needed').length).toBe(1);
    expect(ledger()).toEqual({});
    expect(lastSeen()).toBe(TS);
  });

  it('On: the runner is called (control), nothing is logged as manual', async () => {
    watchSetup(ON_ID);
    await loadWatch().pollChannelsOnce(() => {});
    expect(S.runnerCalls).toBe(1);
    expect(chLog().some((x) => x.status === 'manual_reply_needed')).toBe(false);
  });

  it('the global switch wins: a disabled watch does nothing', async () => {
    watchSetup(OFF_ID);
    const cfg = store.load('slackChannelWatchConfig');
    cfg.enabled = false;
    store.save('slackChannelWatchConfig', cfg);
    await loadWatch().pollChannelsOnce(() => {});
    expect(S.sent).toEqual([]);
    expect(chLog()).toEqual([]);
  });

  it('PM alert scan: an Off poster is logged for a manual reply and the alert handler is not called; an On poster is handled', async () => {
    watchSetup(OFF_ID, { pmAlertAutoReply: true });
    await loadWatch().pollChannelsOnce(() => {});
    expect(S.pmHandled).toBe(0);
    expect(chLog().find((x) => x.id === CH + ':' + TS)).toMatchObject({ status: 'manual_reply_needed', senderId: OFF_ID });
    store.save('slackChannelReplies', []);
    watchSetup(ON_ID, { pmAlertAutoReply: true });
    await loadWatch().pollChannelsOnce(() => {});
    expect(S.pmHandled).toBe(1);
  });
});

// ── Runner (defense in depth) and the helper ─────────────────────────────
describe('runner and helper', () => {
  it('runner.handleInbound returns the existing no-reply outcome for an Off contact, without running the agent', async () => {
    vi.spyOn(realFasConfig, 'get').mockReturnValue({ enabled: true, mode: 'autonomous' });
    try {
      const r = await realRunner.handleInbound({ engine: 'dm', slackId: OFF_ID, senderName: 'Off Person', text: 'hi', ts: TS });
      expect(r).toEqual({ mode: 'autonomous', letLegacyReply: false, outcome: 'no-reply', decision: { reasonCode: 'AUTO_REPLY_OFF' }, actionOutcomes: [] });
    } finally { vi.restoreAllMocks(); }
  });

  it('autoReplyBlocked: true only for an existing Off contact (case-insensitive); unknown, On and absent are false', () => {
    expect(profiles.autoReplyBlocked(OFF_ID)).toBe(true);
    expect(profiles.autoReplyBlocked(OFF_ID.toLowerCase())).toBe(true);
    expect(profiles.autoReplyBlocked(ON_ID)).toBe(false);
    expect(profiles.autoReplyBlocked('U_NOBODY')).toBe(false);
    expect(profiles.autoReplyBlocked('')).toBe(false);
  });

  it('a lookup error is On (false) and logs a warning', () => {
    const spy = vi.spyOn(store, 'load').mockImplementation(() => { throw new Error('disk down'); });
    try { expect(profiles.autoReplyBlocked(OFF_ID)).toBe(false); expect(off.blocked(OFF_ID)).toBe(false); } finally { spy.mockRestore(); }
  });

  it('the profile carries autoReply from the contact', () => {
    expect(profiles.resolveSender(OFF_ID).autoReply).toBe('off');
    expect(profiles.resolveSender(ON_ID).autoReply).toBe('on');
  });
});

describe('Needs reply count and clearing', () => {
  const entry = (senderId, ts, extra) => Object.assign({ id: 'D1:' + ts, channelId: 'D1', ts, status: 'manual_reply_needed', senderId }, extra || {});

  it('counts entries by sender, ignores other senders and other statuses, and respects lastManualReplyAt', () => {
    const dm = [entry(OFF_ID, '100.1'), entry(OFF_ID, '200.1'), entry(ON_ID, '150.1'), { id: 'x', channelId: 'D1', ts: '300.1', status: 'auto-answered', senderId: OFF_ID }];
    const ch = [entry(OFF_ID, '250.1', { id: 'C1:250.1', channelId: 'C1' })];
    expect(off.needsReplyCount({ slackId: OFF_ID }, [dm, ch])).toBe(3);
    expect(off.needsReplyCount({ slackId: ON_ID }, [dm, ch])).toBe(1);
    expect(off.needsReplyCount({ slackId: OFF_ID, lastManualReplyAt: '200.1' }, [dm, ch])).toBe(1);
    expect(off.needsReplyCount({ slackId: OFF_ID.toLowerCase() }, [dm, ch])).toBe(3);
    expect(off.needsReplyCount({}, [dm])).toBe(0);
  });

  it('a later message of my own in the DM clears it: lastManualReplyAt is written through the Contact Book (reply-seen)', async () => {
    store.save('slackDMReplies', [entry(OFF_ID, nowTs(-60))]);
    const own = nowTs(-30);
    const n = off.noteOwnReplies([{ userId: ME, ts: own, text: 'on it' }, { userId: OFF_ID, ts: nowTs(-60), text: 'q' }], { channelId: 'D1', myUserId: ME, mode: 'dm' });
    expect(n).toBe(1);
    expect(contactOf(OFF_ID).lastManualReplyAt).toBe(own);
    expect(off.needsReplyCount(contactOf(OFF_ID), [dmLog()])).toBe(0);
    // An own message BEFORE the entry does not clear it; another channel is ignored.
    store.save('slackDMReplies', [entry(OFF_ID, nowTs(-10))]);
    expect(off.noteOwnReplies([{ userId: ME, ts: nowTs(-20), text: 'earlier' }], { channelId: 'D1', myUserId: ME, mode: 'dm' })).toBe(0);
    expect(off.noteOwnReplies([{ userId: ME, ts: nowTs(-1), text: 'x' }], { channelId: 'D9', myUserId: ME, mode: 'dm' })).toBe(0);
  });

  it('the DM engine clears Needs reply when its history read shows my later message', async () => {
    const q = nowTs(-60);
    store.save('slackDMReplies', [entry(OFF_ID, q)]);
    const mine = nowTs(-30);
    S.dms = [{ channelId: 'D1', name: 'Pat', isGroup: false }];
    S.messages.D1 = [{ userId: ME, ts: mine, text: 'handled it' }, { userId: OFF_ID, ts: q, text: 'q' }];
    store.save('slackDMAutoReplyConfig', { enabled: true, threads: { D1: { lastSeenTs: mine, name: 'Pat', isGroup: false } } });
    await (await loadDm()).pollDMAutoReplyOnce(() => {});
    expect(contactOf(OFF_ID).lastManualReplyAt).toBe(mine);
  });

  it('a channel-watch entry counts for the contact but clears only on my reply in the same thread', () => {
    const e = { id: 'C1:500.1', channelId: 'C1', ts: '500.1', status: 'manual_reply_needed', senderId: OFF_ID };
    store.save('slackChannelReplies', [e]);
    expect(off.needsReplyCount(contactOf(OFF_ID), [[], chLog()])).toBe(1);
    // My message elsewhere in the channel does not clear it.
    expect(off.noteOwnReplies([{ userId: ME, ts: '600.1', text: 'other thread', threadTs: '550.1' }, { userId: ME, ts: '601.1', text: 'top level', threadTs: null }], { channelId: 'C1', myUserId: ME, mode: 'channel' })).toBe(0);
    expect(contactOf(OFF_ID).lastManualReplyAt).toBeUndefined();
    // My reply in the entry's own thread does.
    expect(off.noteOwnReplies([{ userId: ME, ts: '700.1', text: 'answered', threadTs: '500.1' }], { channelId: 'C1', myUserId: ME, mode: 'channel' })).toBe(1);
    expect(contactOf(OFF_ID).lastManualReplyAt).toBe('700.1');
    expect(off.needsReplyCount(contactOf(OFF_ID), [[], chLog()])).toBe(0);
  });

  it('people:mark-handled clears the count with an operator write and an audit entry; people:needs-reply reports counts', async () => {
    store.save('slackDMReplies', [entry(OFF_ID, nowTs(-60)), entry(OFF_ID, nowTs(-50))]);
    expect((await call('people:needs-reply')).counts).toEqual({ 'c-off': 2 });
    const r = await call('people:mark-handled', { contactId: 'c-off' });
    expect(r.ok).toBe(true);
    expect(parseFloat(contactOf(OFF_ID).lastManualReplyAt)).toBeGreaterThan(parseFloat(nowTs(-5)) - 5);
    expect((await call('people:needs-reply')).counts).toEqual({});
    expect(store.load('contactAuditLog', []).some((a) => a.via === 'mark-handled' && a.field === 'lastManualReplyAt' && a.actor === 'operator')).toBe(true);
    expect(await call('people:mark-handled', { contactId: 'nope' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await call('people:mark-handled', { contactId: 'c-off', extra: 1 })).toMatchObject({ ok: false, field: 'extra' });
    expect(await call('people:mark-handled', {})).toMatchObject({ ok: false, field: 'contactId' });
  });

  it('lastManualReplyAt cannot be set by an editor save (system-owned), only by reply-seen', () => {
    contactBook.upsert({ id: 'c-off', lastManualReplyAt: '999.9' }, { operator: true, via: 'edit' });
    expect(contactOf(OFF_ID).lastManualReplyAt).toBeUndefined();
    contactBook.upsert({ id: 'c-off', lastManualReplyAt: '999.9' }, { operator: false, via: 'reply-seen' });
    expect(contactOf(OFF_ID).lastManualReplyAt).toBe('999.9');
  });

  it('the inbound REASON table has the new code', () => {
    expect(inbound.REASON.AUTO_REPLY_OFF).toBe('auto_reply_off');
  });
});
