// tests/followup-mcs-hve-send.test.js — MCS HVE delivery through the EXISTING MCS Buddy path:
// followup_assist.sendMcsBuddy over a real facade and temp SQLite, a fake Slack and a fake Contact Book.
// Exactly one DM per escalation row, retry safe, and the guards (no buddy, several buddies, unauthenticated,
// shadow, not leader, not pending) send nothing. No live Slack.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
vi.setConfig({ testTimeout: 30000 });
const F = require('./helpers/autopilot-fakes.cjs');
const A = require('../src/scrapers/followup_assist');
const MIN = 60000;
const H = 60 * MIN;
const at = (d, h = 10, m = 0) => new Date(2026, 10, d, h, m).getTime();
const iso = (ms) => new Date(ms).toISOString();
const NOW = at(28, 12);
const WR1 = '11111111-1111-4111-8111-111111111111';
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const mcsContact = (over) => Object.assign({ id: 'c1', identityType: 'mcs', enabled: true, slackId: 'U0MCSBUD1', name: 'MCS Buddy' }, over || {});
const row = (extra) => Object.assign({
  equipmentId: 'U100', aaid: 'aaid-1', assetType: 'tractor', workRequestId: WR1, created: iso(at(10, 8)), lifecycleState: 'Unavailable',
  lifecycleReason: 'Offsite Shop Repair', dealerName: 'Example Truck Center', vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO',
  asistSrUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/900100', offsiteStage: 'approval', offsiteStageSince: iso(NOW - 40 * MIN),
  estimateStatus: 'submitted', estimateSubmittedAt: iso(NOW - 30 * MIN), estimateSubmittedAmount: 45000, estimatePendingCost: '', escalations: '', serviceState: 'Open',
  offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] },
}, extra || {});
let env;
function stage(mode) {
  F.freshDb('hvesend');
  env = F.mkEnv({ clock: F.clock(NOW), world: F.mkWorld({ rows: [row()], lastOkAt: NOW - H }), autopilot: { followUp: { actions: { offsiteUpdate: { mode: 'off' } } } } });
  F.schema.ensureSchema();
  if (mode) expect(env.ap.setConfig({ followUp: { actions: { mcsHveEscalation: { mode } } } }).ok).toBe(true);
  env.ctl.followUpPassOnce({ now: NOW });
  const r = F.cs.listFollowUps({ unitId: 'U100', limit: 50 }).find((x) => x.action === 'mcsHveEscalation');
  expect(r).toBeTruthy();
  return r;
}
function fakeSlack(over) {
  return Object.assign({
    checkLiveAuth: vi.fn(async () => ({ authenticated: true, userId: 'U0ME' })),
    openConversation: vi.fn(async () => 'D0MCS'),
    sendToChannel: vi.fn(async () => ({ ok: true })),
  }, over || {});
}
function deps(over) {
  const o = over || {};
  return {
    store: { load: (k, fb) => (k === 'contacts' ? (o.contacts === undefined ? [mcsContact()] : o.contacts) : fb) },
    slack: o.slack || fakeSlack(), cluster: o.cluster || { mayRunProduction: () => true }, logger: silent, clock: () => NOW,
  };
}
beforeEach(() => { A._resetForTests(); });

describe('MCS HVE Slack DM', () => {
  it('Approve: nothing is sent while the card is pending (staging never touches Slack)', () => {
    stage();
    expect(env.world.calls.slack).toBe(0);
  });
  it('one DM to the one MCS Buddy with the HVE facts, recorded as sent_dm on channel slack_mcs; a second call sends nothing', async () => {
    const r = stage();
    const d = deps();
    expect(await A.sendMcsBuddy(env.ap, r.followup_id, d)).toEqual({ ok: true, status: 'sent_dm', channel: 'slack_mcs' });
    expect(d.slack.openConversation).toHaveBeenCalledTimes(1);
    expect(d.slack.openConversation).toHaveBeenCalledWith({ id: 'U0MCSBUD1', type: 'user' });
    expect(d.slack.sendToChannel).toHaveBeenCalledTimes(1);
    const text = d.slack.sendToChannel.mock.calls[0][1];
    expect(d.slack.sendToChannel.mock.calls[0][0]).toBe('D0MCS');
    expect(text).toBe(A._hveText(F.cs.followUpById(r.followup_id).facts));
    expect(text).toContain('*U100* \u00B7 Example Truck Center: estimate waiting for approval \u00B7 EST $45,000');
    expect(F.cs.followUpById(r.followup_id)).toMatchObject({ status: 'sent_dm' });
    expect(await A.sendMcsBuddy(env.ap, r.followup_id, d)).toEqual({ ok: false, code: 'NOT_PENDING' });
    expect(d.slack.sendToChannel).toHaveBeenCalledTimes(1);
  });
  it('later passes neither re-stage the row nor send again', async () => {
    const r = stage();
    const d = deps();
    await A.sendMcsBuddy(env.ap, r.followup_id, d);
    for (let i = 0; i < 3; i++) { env.clock.advance(5 * MIN); env.ctl.followUpPassOnce({ now: env.clock.now() }); }
    const rows = F.cs.listFollowUps({ unitId: 'U100', limit: 50 }).filter((x) => x.action === 'mcsHveEscalation');
    expect(rows.map((x) => x.status)).toEqual(['sent_dm']);
    expect(await A.sendMcsBuddy(env.ap, r.followup_id, d)).toEqual({ ok: false, code: 'NOT_PENDING' });
    expect(d.slack.sendToChannel).toHaveBeenCalledTimes(1);
  });
  it('a double click is IN_FLIGHT: one DM', async () => {
    const r = stage();
    let release;
    const slack = fakeSlack({ checkLiveAuth: vi.fn(() => new Promise((res) => { release = () => res({ authenticated: true }); })) });
    const d = deps({ slack });
    const p1 = A.sendMcsBuddy(env.ap, r.followup_id, d);
    const p2 = A.sendMcsBuddy(env.ap, r.followup_id, d);
    await new Promise((res) => setTimeout(res, 0));
    release();
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toEqual({ ok: true, status: 'sent_dm', channel: 'slack_mcs' });
    expect(b).toEqual({ ok: false, code: 'IN_FLIGHT' });
    expect(slack.sendToChannel).toHaveBeenCalledTimes(1);
  });
  it('retry safe: a DM that went out but was not recorded is only re-recorded, never sent twice', async () => {
    const r = stage();
    const d = deps();
    let marks = 0;
    const real = env.ap.markFollowUpDelivered;
    const ap = new Proxy(env.ap, { get(t, p) { if (p === 'markFollowUpDelivered') return (id, i) => (++marks === 1 ? { ok: false, code: 'INTERNAL' } : real(id, i)); return t[p]; } });
    expect(await A.sendMcsBuddy(ap, r.followup_id, d)).toEqual({ ok: false, code: 'NOT_RECORDED', sent: true });
    expect(await A.sendMcsBuddy(ap, r.followup_id, d)).toEqual({ ok: true, status: 'sent_dm', channel: 'slack_mcs' });
    expect(d.slack.sendToChannel).toHaveBeenCalledTimes(1);
    expect(F.cs.followUpById(r.followup_id).status).toBe('sent_dm');
  });
  it('a failed Slack send leaves the row pending so the card can retry; the retry sends once', async () => {
    const r = stage();
    const slack = fakeSlack({ sendToChannel: vi.fn(async () => { throw new Error('x'); }) });
    expect(await A.sendMcsBuddy(env.ap, r.followup_id, deps({ slack }))).toEqual({ ok: false, code: 'SEND_FAILED' });
    expect(F.cs.followUpById(r.followup_id).status).toBe('pending');
    const ok = deps();
    expect(await A.sendMcsBuddy(env.ap, r.followup_id, ok)).toEqual({ ok: true, status: 'sent_dm', channel: 'slack_mcs' });
    expect(ok.slack.sendToChannel).toHaveBeenCalledTimes(1);
  });
  it('no buddy, several buddies, unauthenticated and not-leader send nothing and leave the row pending', async () => {
    const r = stage();
    const cases = [
      [deps({ contacts: [] }), 'NO_MCS_BUDDY'],
      [deps({ contacts: [mcsContact(), mcsContact({ id: 'c2', slackId: 'U0MCSBUD2' })] }), 'MULTIPLE_MCS_BUDDIES'],
      [deps({ slack: fakeSlack({ checkLiveAuth: vi.fn(async () => ({ authenticated: false })) }) }), 'SLACK_NOT_AUTHENTICATED'],
      [deps({ cluster: { mayRunProduction: () => false } }), 'NOT_LEADER'],
    ];
    for (const [d, code] of cases) {
      expect(await A.sendMcsBuddy(env.ap, r.followup_id, d)).toEqual({ ok: false, code });
      expect(d.slack.sendToChannel).not.toHaveBeenCalled();
    }
    expect(F.cs.followUpById(r.followup_id).status).toBe('pending');
  });
  it('Shadow: the row is not pending (no button, no DM) and the global shadow refuses the send', async () => {
    const r = stage('shadow');
    const d = deps();
    expect(r.status).toBe('shadow');
    expect(await A.sendMcsBuddy(env.ap, r.followup_id, d)).toEqual({ ok: false, code: 'NOT_PENDING' });
    expect(d.slack.sendToChannel).not.toHaveBeenCalled();
    const p = stage();
    env.ap.setConfig({ followUp: { shadow: true } });
    expect(await A.sendMcsBuddy(env.ap, p.followup_id, d)).toEqual({ ok: false, code: 'SHADOW' });
    expect(d.slack.sendToChannel).not.toHaveBeenCalled();
  });
  it('a row of another action is NOT_FOUND', async () => {
    const r = stage();
    const other = F.cs.listFollowUps({ unitId: 'U100', limit: 50 }).find((x) => x.action !== 'mcsHveEscalation');
    const d = deps();
    if (other) expect(await A.sendMcsBuddy(env.ap, other.followup_id, d)).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await A.sendMcsBuddy(env.ap, 'fu_0123456789abcdef', d)).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(d.slack.sendToChannel).not.toHaveBeenCalled();
    expect(r.followup_id).toBeTruthy();
  });
  it('a mcsBuddyEscalation row still renders the out-of-scope text (regression)', () => {
    const t = A._mcsText({ unit: '324040', vendor: 'COX', signals: ['vendor_out_of_scope'] });
    expect(t).toContain('out of scope for 1P vendor');
    expect(t).not.toContain('High Value');
  });
});
