// tests/fas-escalation-alert.test.js
//
// FAS escalation detector + notifier (src/fas-escalation/alert.js). Every side
// effect is injected: search, isWarm, domicile filter, store, in-app post,
// Slack sender, clock, logger. No vi.mock of src modules.
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createFasEscalationAlert, createJustMeSender, runSafe, normalizeEscalations, isFasMatch, resolveToken } = require('../src/fas-escalation/alert');

const T0 = Date.parse('2026-11-20T12:00:00Z');
const DAY = 86400000;

function fakeStore(init = {}) {
  const data = JSON.parse(JSON.stringify(init));
  return {
    data,
    load: vi.fn((k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d)),
    save: vi.fn((k, v) => { data[k] = JSON.parse(JSON.stringify(v)); }),
  };
}
function spyLog() {
  const lines = [];
  const f = (lvl) => vi.fn((m) => lines.push(lvl + ' ' + m));
  return { lines, info: f('info'), warn: f('warn'), debug: f('debug'), error: f('error') };
}
const wo = (unit, id, esc = ['FAS'], extra = {}) => Object.assign({
  assetDisplayName: unit, workRequestId: id, vendor: 'ACME TRUCK', assetDomicileSite: 'DXX1',
  actualStartDateTime: T0 - 4 * DAY, escalations: esc, comments: 'SECRET-COMMENT-TEXT',
}, extra);

function harness(opts = {}) {
  const st = opts.fs || fakeStore(Object.assign({ settings: {} }, opts.store || {}));
  let results = opts.results || [[]];
  let call = 0;
  const search = opts.search || vi.fn(async () => results[Math.min(call++, results.length - 1)]);
  const postInApp = vi.fn(() => ({ ok: true, posted: 1 }));
  const sendSlack = opts.sendSlack || vi.fn(async () => ({ ok: true }));
  const log = spyLog();
  const a = createFasEscalationAlert({
    isWarm: opts.isWarm || (() => true),
    search,
    resolveDomicileFilter: () => ['DXX1', 'OPR1'],
    load: st.load, save: st.save,
    loadSettings: () => st.data.settings || {},
    postInApp, sendSlack, now: () => T0, log,
    mapVendor: (v) => (v === 'ACME TRUCK' ? 'Acme Truck' : v || ''),
  });
  return { a, fs: st, search, postInApp, sendSlack, log, setResults: (r) => { results = r; call = 0; } };
}

describe('detect + notify', () => {
  it('a FAS WR in scope -> one in-app note and one Slack DM with unit, vendor, site, days, link', async () => {
    const h = harness({ results: [[wo('U100', 'wr-1')]] });
    const r = await h.a.run({ fleetRows: [] });
    expect(r).toMatchObject({ ran: true, found: 1, newCount: 1, notified: 1, slackSent: 1, cleared: 0 });
    expect(h.search).toHaveBeenCalledWith({ assetDomicileSites: ['DXX1', 'OPR1'] }, { filters: { escalations: ['FAS'] }, maxPages: 3 });
    expect(h.postInApp).toHaveBeenCalledTimes(1);
    const notes = h.postInApp.mock.calls[0][0];
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ unit: 'U100', wr: 'wr-1', family: 'fas-esc', title: 'FAS escalation', severity: 'high', source: 'fas-escalation' });
    for (const s of ['U100', 'Acme Truck', 'DXX1', '4d down', 'https://aap-na.corp.amazon.com/v2/service/wr-1']) expect(notes[0].text).toContain(s);
    expect(h.sendSlack).toHaveBeenCalledTimes(1);
    const body = h.sendSlack.mock.calls[0][0];
    for (const s of ['*FAS escalation*', '*U100*', 'Acme Truck', 'DXX1', '4d down', '<https://aap-na.corp.amazon.com/v2/service/wr-1|WR>']) expect(body).toContain(s);
    const seen = h.fs.data.fasEscalationSeen.seen['U100|wr-1'];
    expect(seen).toMatchObject({ unit: 'U100', wr: 'wr-1', firstSeenAt: T0, inAppAt: T0, slackAt: T0, slackTries: 1 });
  });

  it('prefers the fleet row daysDown and serviceUrl when present', async () => {
    const h = harness({ results: [[wo('U100', 'wr-1')]] });
    await h.a.run({ fleetRows: [{ equipmentId: 'U100', workRequestId: 'wr-1', daysDown: '9', serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/wr-1' }] });
    expect(h.postInApp.mock.calls[0][0][0].text).toContain('9d down');
  });

  it('same escalation next cycle -> no re-notify', async () => {
    const h = harness({ results: [[wo('U100', 'wr-1')]] });
    await h.a.run({});
    const r2 = await h.a.run({});
    expect(r2).toMatchObject({ ran: true, found: 1, newCount: 0 });
    expect(h.postInApp).toHaveBeenCalledTimes(1);
    expect(h.sendSlack).toHaveBeenCalledTimes(1);
  });

  it('cleared escalation drops out of last-seen; re-escalation notifies again', async () => {
    const h = harness({ results: [[wo('U100', 'wr-1')], [], [wo('U100', 'wr-1')]] });
    await h.a.run({});
    const r2 = await h.a.run({});
    expect(r2).toMatchObject({ ran: true, found: 0, cleared: 1 });
    expect(h.fs.data.fasEscalationSeen.seen).toEqual({});
    await h.a.run({});
    expect(h.postInApp).toHaveBeenCalledTimes(2);
    expect(h.sendSlack).toHaveBeenCalledTimes(2);
  });

  it('AAP cold -> no search, no notify, no save, no throw', async () => {
    const h = harness({ isWarm: () => false, results: [[wo('U100', 'wr-1')]] });
    const r = await h.a.run({});
    expect(r).toEqual({ ran: false, reason: 'cold' });
    expect(h.search).not.toHaveBeenCalled();
    expect(h.postInApp).not.toHaveBeenCalled();
    expect(h.sendSlack).not.toHaveBeenCalled();
    expect(h.fs.save).not.toHaveBeenCalled();
    await h.a.run({});
    expect(h.log.lines.filter((l) => l.includes('not warm'))).toHaveLength(1);
  });

  it('search rejects -> search-failed, store unchanged; runSafe never rejects', async () => {
    const init = { settings: {}, fasEscalationSeen: { initializedAt: 1, seen: { 'U1|w1': { unit: 'U1', wr: 'w1', slackAt: 1 } } } };
    const h = harness({ store: init, search: vi.fn(async () => { throw new Error('boom'); }) });
    const r = await h.a.run({});
    expect(r).toEqual({ ran: false, reason: 'search-failed' });
    expect(h.fs.save).not.toHaveBeenCalled();
    expect(h.fs.data.fasEscalationSeen.seen['U1|w1']).toBeTruthy();
    const out = await runSafe({ fleetRows: 'garbage' });
    expect(out === null || typeof out === 'object').toBe(true);
  });

  it('isWarm throwing counts as cold', async () => {
    const h = harness({ isWarm: () => { throw new Error('x'); } });
    expect(await h.a.run({})).toEqual({ ran: false, reason: 'cold' });
  });
});

describe('escalation shapes', () => {
  const shapes = [['array of strings', ['FAS']], ['objects with value', [{ value: 'FAS' }]], ['objects with name', [{ name: 'FAS Team' }]], ['delimited string', 'FAS; MCS']];
  for (const [label, esc] of shapes) {
    it(label + ' is detected', async () => {
      const h = harness({ results: [[wo('U1', 'w1', esc)]] });
      const r = await h.a.run({});
      expect(r.newCount).toBe(1);
    });
  }
  it('workRequest.escalations is read when escalations is absent', async () => {
    const w = wo('U1', 'w1', undefined); delete w.escalations; w.workRequest = { escalations: [{ code: 'FAS' }] };
    const h = harness({ results: [[w]] });
    expect((await h.a.run({})).newCount).toBe(1);
  });
  it("['MCS'] is not detected and the none-carried log fires once", async () => {
    const h = harness({ results: [[wo('U1', 'w1', ['MCS'])]] });
    expect((await h.a.run({})).found).toBe(0);
    await h.a.run({});
    expect(h.postInApp).not.toHaveBeenCalled();
    expect(h.log.lines.filter((l) => l.includes('none carried token'))).toHaveLength(1);
    expect(h.log.lines.filter((l) => l.includes('escalation values seen: [MCS]'))).toHaveLength(1);
  });
  it('pure helpers', () => {
    expect(normalizeEscalations(['FAS', ' FAS ', { label: 'MCS' }, null, 3])).toEqual(['FAS', 'MCS', '3']);
    expect(normalizeEscalations(undefined)).toEqual([]);
    expect(isFasMatch(['fas'], 'FAS')).toBe(true);
    expect(isFasMatch(['FASTRACK'], 'FAS')).toBe(false);
    expect(isFasMatch(['Escalated to FAS lead'], 'FAS')).toBe(true);
    expect(resolveToken({ fasEscalationToken: '  FAS2 ' })).toBe('FAS2');
    expect(resolveToken({ fasEscalationToken: 'bad<token>' })).toBe('FAS');
    expect(resolveToken({})).toBe('FAS');
  });
});

describe('settings', () => {
  it('fasEscalationAlerts:false -> disabled, no search', async () => {
    const h = harness({ store: { settings: { fasEscalationAlerts: false } }, results: [[wo('U1', 'w1')]] });
    expect(await h.a.run({})).toEqual({ ran: false, reason: 'disabled' });
    expect(h.search).not.toHaveBeenCalled();
  });
  it('custom token is the filter and the matcher; invalid falls back to FAS', async () => {
    const h = harness({ store: { settings: { fasEscalationToken: 'FAS2' } }, results: [[wo('U1', 'w1', ['FAS2']), wo('U2', 'w2', ['FAS'])]] });
    const r = await h.a.run({});
    expect(h.search.mock.calls[0][1]).toEqual({ filters: { escalations: ['FAS2'] }, maxPages: 3 });
    expect(r.found).toBe(1);
    expect(h.postInApp.mock.calls[0][0][0].unit).toBe('U1');
    const h2 = harness({ store: { settings: { fasEscalationToken: '<x>' } }, results: [[]] });
    await h2.a.run({});
    expect(h2.search.mock.calls[0][1].filters).toEqual({ escalations: ['FAS'] });
  });
});

describe('Slack retry and caps', () => {
  it('Slack skipped -> in-app fires once; Slack retried until 3 tries, then stops', async () => {
    const sendSlack = vi.fn(async () => ({ ok: false, reason: 'no-justme-channel' }));
    const h = harness({ sendSlack, results: [[wo('U1', 'w1')]] });
    for (let i = 0; i < 5; i++) await h.a.run({});
    expect(h.postInApp).toHaveBeenCalledTimes(1);
    expect(sendSlack).toHaveBeenCalledTimes(3);
    expect(h.fs.data.fasEscalationSeen.seen['U1|w1']).toMatchObject({ slackAt: null, slackTries: 3 });
  });
  it('a later Slack success stops the retries', async () => {
    let n = 0;
    const sendSlack = vi.fn(async () => ({ ok: ++n >= 2 }));
    const h = harness({ sendSlack, results: [[wo('U1', 'w1')]] });
    for (let i = 0; i < 4; i++) await h.a.run({});
    expect(sendSlack).toHaveBeenCalledTimes(2);
    expect(h.fs.data.fasEscalationSeen.seen['U1|w1'].slackAt).toBe(T0);
  });
  it('8 new WRs -> 8 in-app notes, 5 Slack DMs + 1 summary', async () => {
    const list = Array.from({ length: 8 }, (_, i) => wo('U' + i, 'w' + i));
    const h = harness({ results: [list] });
    const r = await h.a.run({});
    expect(r.newCount).toBe(8);
    expect(h.postInApp.mock.calls[0][0]).toHaveLength(8);
    expect(h.sendSlack).toHaveBeenCalledTimes(6);
    expect(h.sendSlack.mock.calls[5][0]).toContain('+3 more FAS escalations, see the app');
    expect(Object.values(h.fs.data.fasEscalationSeen.seen).every((e) => e.slackAt === T0)).toBe(true);
    await h.a.run({});
    expect(h.sendSlack).toHaveBeenCalledTimes(6);
  });
});

describe('default Just Me sender', () => {
  const CFG = { enabled: true, channels: [{ id: 'CPART', replyMode: 'mentions' }, { id: 'DJUST', replyMode: 'justme' }] };
  function sender(opts = {}) {
    const st = fakeStore(Object.assign({ slackChannelWatchConfig: CFG }, opts.store || {}));
    const slack = {
      checkLiveAuth: vi.fn(async () => (opts.auth || { authenticated: true, userId: 'U1' })),
      sendToChannel: vi.fn(async () => ({ ok: true })),
    };
    const send = createJustMeSender({ load: st.load, slack, log: spyLog(), mayRunProduction: opts.mayRunProduction || (() => true) });
    return { send, slack };
  }
  it('posts to the Just Me channel and starts with <@me>', async () => {
    const s = sender();
    expect(await s.send('🚨 *FAS escalation* — *U1*')).toEqual({ ok: true });
    expect(s.slack.sendToChannel).toHaveBeenCalledTimes(1);
    const [ch, text, thread, o] = s.slack.sendToChannel.mock.calls[0];
    expect(ch).toBe('DJUST');
    expect(text.startsWith('<@U1> ')).toBe(true);
    expect(thread).toBe(null);
    expect(o).toEqual({ unfurl: false });
  });
  it('skips when there is no Just Me channel', async () => {
    const s = sender({ store: { slackChannelWatchConfig: { enabled: true, channels: [{ id: 'CPART', replyMode: 'mentions' }] } } });
    expect(await s.send('x')).toEqual({ ok: false, reason: 'no-justme-channel' });
    expect(s.slack.sendToChannel).not.toHaveBeenCalled();
  });
  it('refuses when the Just Me channel is an operator channel', async () => {
    const s = sender({ store: { operatorChannels: { operators: [{ channelId: 'DJUST' }] } } });
    expect(await s.send('x')).toEqual({ ok: false, reason: 'operator-channel' });
    expect(s.slack.sendToChannel).not.toHaveBeenCalled();
  });
  it('skips when not the production leader', async () => {
    const s = sender({ mayRunProduction: () => false });
    expect(await s.send('x')).toEqual({ ok: false, reason: 'not-leader' });
    expect(s.slack.checkLiveAuth).not.toHaveBeenCalled();
  });
  it('skips when Slack is not authenticated', async () => {
    const s = sender({ auth: { authenticated: false } });
    expect(await s.send('x')).toEqual({ ok: false, reason: 'not-authenticated' });
    expect(s.slack.sendToChannel).not.toHaveBeenCalled();
  });
});

describe('logging', () => {
  it('logs only counts, unit numbers, WR ids and escalation names', async () => {
    const h = harness({ results: [[wo('U100', 'wr-1'), wo('U200', 'wr-2', ['MCS'])]] });
    await h.a.run({});
    const all = h.log.lines.join('\n');
    for (const bad of ['ACME', 'Acme', 'DXX1', 'SECRET-COMMENT-TEXT', 'https://', 'FAS escalation*', 'd down']) expect(all).not.toContain(bad);
    expect(all).toContain('U100');
    expect(all).toContain('wr-1');
  });
});
