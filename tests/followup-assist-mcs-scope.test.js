// tests/followup-assist-mcs-scope.test.js — per-scope MCS Buddy (DESIGN 10.3). sendMcsBuddy and mcsBuddiesOf with an
// in-memory store, a fake Slack and a fake autopilot facade. No network, no vi.mock of src/store.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-mcsscope-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const A = require('../src/scrapers/followup_assist');

const FU_ID = 'fu_abc0000000000001';
const NOW = Date.UTC(2026, 10, 28, 17, 0);
const silent = { info() {}, warn() {}, debug() {}, error() {} };

const buddy = (id, slackId, over) => Object.assign({ id, slackId, name: id, identityType: 'mcs', enabled: true }, over || {});
const v2 = (id, slackId, operators, domiciles) => buddy(id, slackId, { scopeVersion: 2, operators, domiciles });

function mkAp(row, facts) {
  const item = { followup_id: FU_ID, unit_id: '324040', action: 'mcsBuddyEscalation', status: 'pending',
    facts: Object.assign({ unit: '324040', vendor: 'COX', wrId: '3175f2e7', signals: ['vendor_out_of_scope'], quote: 'can not proceed', downtimeDays: 3, domicile: 'ABE40' }, facts || {}) };
  return {
    followUpConfig: () => ({ ok: true, config: { shadow: false, actions: {} } }),
    mcsFollowUp: () => ({ ok: true, item }),
    unitRow: vi.fn(() => (row === null ? { ok: false } : { ok: true, row })),
    markFollowUpDelivered: vi.fn(() => ({ ok: true })),
  };
}
function mkDeps(contacts) {
  const slack = {
    checkLiveAuth: vi.fn(async () => ({ authenticated: true })),
    openConversation: vi.fn(async () => 'D0MCS'),
    sendToChannel: vi.fn(async () => ({ ok: true })),
  };
  return { slack, store: { load: (k, dflt) => (k === 'contacts' ? contacts : dflt), save() {} }, cluster: { mayRunProduction: () => true }, logger: silent, clock: () => NOW };
}

beforeEach(() => { A._resetForTests(); });

describe('mcsBuddiesOf with a unit context', () => {
  const list = [v2('a', 'U1', ['*'], ['ABE40']), v2('b', 'U2', ['*'], ['AVP40']), v2('c', 'U3', ['TUZR'], ['*']), buddy('legacy', 'U4'), buddy('off', 'U5', { enabled: false })];

  it('one argument is unchanged: every enabled MCS contact with a Slack id', () => {
    expect(A.mcsBuddiesOf(list).map((c) => c.id)).toEqual(['a', 'b', 'c', 'legacy']);
  });

  it('with a unit it keeps only the buddies whose scope covers it (v2 AND rule); legacy All/All always covers', () => {
    expect(A.mcsBuddiesOf(list, { operator: 'TUZR', domicileSite: 'ABE40' }).map((c) => c.id)).toEqual(['a', 'c', 'legacy']);
    expect(A.mcsBuddiesOf(list, { operator: 'OTHR', domicileSite: 'AVP40' }).map((c) => c.id)).toEqual(['b', 'legacy']);
    expect(A.mcsBuddiesOf(list, { operator: 'OTHR', domicileSite: 'ZZZ99' }).map((c) => c.id)).toEqual(['legacy']);
  });

  it('an empty operator matches only operator-All buddies', () => {
    expect(A.mcsBuddiesOf(list, { operator: '', domicileSite: 'ABE40' }).map((c) => c.id)).toEqual(['a', 'legacy']);
  });
});

describe('sendMcsBuddy per scope', () => {
  it('sends to the one buddy that covers the unit (scope from the live fleet row)', async () => {
    const d = mkDeps([v2('a', 'U1', ['*'], ['ABE40']), v2('b', 'U2', ['*'], ['AVP40'])]);
    const ap = mkAp({ operator: 'TUZR', domicileSite: 'AVP40' }, { domicile: 'ABE40' });   // the row wins over the staged facts
    const r = await A.sendMcsBuddy(ap, FU_ID, d);
    expect(r).toEqual({ ok: true, status: 'sent_dm', channel: 'slack_mcs' });
    expect(d.slack.openConversation).toHaveBeenCalledWith({ id: 'U2', type: 'user' });
    expect(ap.unitRow).toHaveBeenCalledWith('324040');
  });

  it('NO_MCS_BUDDY when there is none at all, with no Slack call', async () => {
    const d = mkDeps([{ id: 'x', identityType: 'internal', slackId: 'U9', enabled: true }]);
    expect(await A.sendMcsBuddy(mkAp({ operator: 'T', domicileSite: 'ABE40' }), FU_ID, d)).toEqual({ ok: false, code: 'NO_MCS_BUDDY' });
    expect(d.slack.checkLiveAuth).not.toHaveBeenCalled();
    expect(d.slack.sendToChannel).not.toHaveBeenCalled();
  });

  it('NO_MCS_BUDDY_FOR_SCOPE when buddies exist but none covers the unit, with no Slack call', async () => {
    const d = mkDeps([v2('a', 'U1', ['*'], ['AVP40']), v2('c', 'U3', ['OTHR'], ['*'])]);
    expect(await A.sendMcsBuddy(mkAp({ operator: 'TUZR', domicileSite: 'ABE40' }), FU_ID, d)).toEqual({ ok: false, code: 'NO_MCS_BUDDY_FOR_SCOPE' });
    expect(d.slack.checkLiveAuth).not.toHaveBeenCalled();
    expect(d.slack.openConversation).not.toHaveBeenCalled();
    expect(d.slack.sendToChannel).not.toHaveBeenCalled();
  });

  it('MULTIPLE_MCS_BUDDIES when more than one covers the unit, with no Slack call', async () => {
    const d = mkDeps([v2('a', 'U1', ['*'], ['ABE40']), v2('c', 'U3', ['TUZR'], ['*'])]);
    expect(await A.sendMcsBuddy(mkAp({ operator: 'TUZR', domicileSite: 'ABE40' }), FU_ID, d)).toEqual({ ok: false, code: 'MULTIPLE_MCS_BUDDIES' });
    expect(d.slack.sendToChannel).not.toHaveBeenCalled();
  });

  it('a missing fleet row falls back to facts.domicile with an empty operator', async () => {
    const onlyAll = mkDeps([v2('a', 'U1', ['*'], ['ABE40']), v2('c', 'U3', ['TUZR'], ['ABE40'])]);
    expect(await A.sendMcsBuddy(mkAp(null), FU_ID, onlyAll)).toEqual({ ok: true, status: 'sent_dm', channel: 'slack_mcs' });
    expect(onlyAll.slack.openConversation).toHaveBeenCalledWith({ id: 'U1', type: 'user' });
    A._resetForTests();
    const none = mkDeps([v2('c', 'U3', ['TUZR'], ['ABE40'])]);
    expect(await A.sendMcsBuddy(mkAp(null), FU_ID, none)).toEqual({ ok: false, code: 'NO_MCS_BUDDY_FOR_SCOPE' });
    expect(none.slack.sendToChannel).not.toHaveBeenCalled();
  });

  it('a facade without unitRow behaves like a missing row', async () => {
    const d = mkDeps([buddy('legacy', 'U4')]);
    const ap = mkAp({ operator: 'T', domicileSite: 'ABE40' });
    delete ap.unitRow;
    expect(await A.sendMcsBuddy(ap, FU_ID, d)).toEqual({ ok: true, status: 'sent_dm', channel: 'slack_mcs' });
  });
});
