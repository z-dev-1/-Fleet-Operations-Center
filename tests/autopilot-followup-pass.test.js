// tests/autopilot-followup-pass.test.js — the every-tick follow-up pass and its facade (off-site
// follow-up design §B12.3, §B12.4, §B13): staging, closes (sent_seen / superseded / expired /
// not_down / episode_changed / disabled), FLEET_STALE, modes, business hours, restart, judge wait,
// dismiss, the read paths, the AI reservation, and the mandatory fixes MF-2 (2ND REQUEST after
// sent_seen), MF-3 (same followup_id pending over ticks), MF-7 (facade exports) and MF-10 (the
// pass driven through controller.followUpPassOnce). Fake ports, fake reason, temp SQLite.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
vi.setConfig({ testTimeout: 30000 });
const F = require('./helpers/autopilot-fakes.cjs');
const RAD = require('../src/writes/relay-action-draft');
import * as U320170 from './fixtures/repair-timeline/u320170.js';

const MIN = 60000;
const H = 60 * MIN;
const DAY = 24 * H;
const at = (d, h = 10, m = 0) => new Date(2026, 10, d, h, m).getTime();
const iso = (ms) => new Date(ms).toISOString();
const utcLine = (ms, who, text) => iso(ms).slice(0, 16).replace('T', ' ') + ' ' + who + ': ' + text;
const NOW = at(28, 12);   // Sat 11/28/2026 12:00 local
const EST_URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/900100';
const DTNA_URL = 'https://dtna.my.site.com/Servicetracker/s/case/500AbCdEfGhIjKlMnO';
const US = 'Sam Coordinator (Amazon Logistics)';
const EP = 'wr-1:900100';
const dfact = (o) => Object.assign({ source: 'decisiv', side: 'dealer', via: 'note' }, o);
const etrFact = (ymd, t) => dfact({ kind: 'etcMention', etcKind: 'repairCompletion', value: ymd, at: iso(t) });

// An approved off-site unit whose dealer ETR 11/26 has passed: stages UPDATE_REQUEST_REVISED.
function mkRow(unit, extra) {
  return Object.assign({
    equipmentId: unit || 'U100', assetType: 'tractor', workRequestId: 'wr-1', created: iso(at(10, 8)), lifecycleState: 'Unavailable',
    lifecycleReason: 'Offsite Shop Repair', dealerName: 'Example Truck Center', savedPrimaryComponent: 'Engine', asistSrUrl: EST_URL,
    vendorWorkOrderId: '55', offsiteStage: 'repair', offsiteStageSince: iso(at(24, 9)), estimateStatus: 'approved',
    offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] }, relayFacts: { facts: [], events: [] },
  }, extra || {});
}
const upRow = (unit) => mkRow(unit, { lifecycleState: 'Available', lifecycleReason: '' });

let env;
function setup(o) {
  const x = o || {};
  if (!x.keepDb) F.freshDb('fupass');
  const clock = x.clock || F.clock(NOW);
  const world = x.world || F.mkWorld({ rows: x.rows || [mkRow()], lastOkAt: NOW - H });
  // The Relay Offsite Update action is off by default here so each unit has one dealer item; one test turns it on.
  const autopilot = Object.assign({ followUp: { actions: { offsiteUpdate: { mode: 'off' } } } }, x.autopilot || {});
  env = F.mkEnv(Object.assign({ clock, world, autopilot }, x.mkEnv || {}));
  F.schema.ensureSchema();
  return env;
}
const pass = (e) => (e || env).ctl.followUpPassOnce({ now: (e || env).clock.now() });
const fus = (u) => F.cs.listFollowUps({ unitId: u || 'U100', limit: 50 });
const one = (u) => { const l = fus(u); expect(l.length).toBe(1); return l[0]; };
const renderRow = (r) => RAD.renderUpdateRequest(r.facts, {}, {
  followUp: { templateId: r.template, asks: r.asks, confirmAsks: r.confirmAsks, repeat: r.repeat, commitment: r.commitment, escalate: r.escalate, refMode: r.ref && r.ref.refMode },
}).text;
const apCase = () => F.engine.prepare('SELECT * FROM ap_case ORDER BY case_id').all();
const setFu = (patch) => { const r = env.ap.setConfig({ followUp: patch }); expect(r.ok).toBe(true); };

beforeEach(() => { vi.restoreAllMocks(); });

describe('MF-10: controller.followUpPassOnce drives the pass', () => {
  it('stages one pending updateRequest row; no detection, no case, no port live call and no reason() call', () => {
    setup();
    const r = pass();
    expect(r).toMatchObject({ ok: true, changed: true, lastPass: { at: NOW, skipped: null, downEvaluated: 1, pendingNoCase: 1 } });
    const row = one();
    expect(row).toMatchObject({ status: 'pending', action: 'updateRequest', template: 'UPDATE_REQUEST_REVISED', case_id: null, episode_key: EP, staged_at: NOW });
    expect(renderRow(row)).toContain('ETR 11/26 MISSED.');
    expect(apCase()).toEqual([]);
    expect(env.world.calls).toEqual({ aapLive: 0, decisivStatus: 0, decisivActivity: 0, slack: 0, aperia: 0 });
    expect(env.reason.calls.length).toBe(0);
    expect(env.ctl.followUpGateFor('u100')).toMatchObject({ decision: 'stage', episodeKey: EP, caseId: null, at: NOW });
  });

  it('with the Offsite Update action on, the new off-site facts also stage an offsiteUpdate row (Relay)', () => {
    setup({ autopilot: { followUp: {} } });
    pass();
    expect(fus().map((r) => [r.action, r.status]).sort()).toEqual([['offsiteUpdate', 'pending'], ['updateRequest', 'pending']]);
    const ou = fus().find((r) => r.action === 'offsiteUpdate');
    expect(ou.resolver.norm).toMatchObject({ etr: '2026-11-26' });
    expect(env.ap.review('unit:U100', 'dismiss-followup:offsiteUpdate').status).toBe('dismissed');
    expect(F.cs.ledgerFor('U100', EP).find((l) => l.source === 'autopilot')).toMatchObject({ channel: 'relay', what: 'facts', status: 'dismissed' });
  });

  it('the pass also runs on a runOnce tick where detection is not due', async () => {
    setup({ rows: [mkRow(), upRow('U200')] });
    await env.ap.runOnce();
    expect(env.ctl.followUpLastPass().at).toBe(NOW);
    env.clock.advance(5 * MIN);
    await env.ap.runOnce();
    expect(env.ctl.followUpLastPass()).toMatchObject({ at: NOW + 5 * MIN, skipped: null, downEvaluated: 1 });
    expect(one().status).toBe('pending');
  });

  it('a throwing follow-up store call does not fail the tick', async () => {
    F.freshDb('fupass');
    const broken = new Proxy(F.cs, { get(t, p) { if (p === 'openFollowUpsAll') return () => { throw Object.assign(new Error('x'), { code: 'BOOM' }); }; return t[p]; } });
    setup({ keepDb: true, mkEnv: { caseStore: broken } });
    const r = await env.ap.runOnce();
    expect(r.ok).toBe(true);
    expect(fus()).toEqual([]);
  });
});

describe('MF-3: the staged item is never an input of its own evaluation', () => {
  it('stage on tick 1, three more ticks with unchanged data -> the same followup_id stays pending with the same staged_at', () => {
    setup();
    pass();
    const first = one();
    for (let i = 0; i < 3; i++) {
      env.clock.advance(5 * MIN);
      expect(pass().changed).toBe(false);
    }
    const now = one();
    expect(now).toMatchObject({ followup_id: first.followup_id, status: 'pending', staged_at: NOW, fingerprint: first.fingerprint });
  });
});

describe('closes (§B12.3 step 4)', () => {
  it('MF-2: stage -> our note -> sent_seen -> 48 h with no dealer update -> a new pending row with 2ND REQUEST - LAST ASKED', () => {
    setup();
    pass();
    const first = one();
    const noteAt = NOW + 10 * MIN;
    env.world.rows[0].asistNotes = utcLine(noteAt, US, renderRow(first));
    env.clock.advance(15 * MIN);
    pass();
    expect(F.cs.followUpById(first.followup_id)).toMatchObject({ status: 'sent_seen', close_reason: 'our_note' });
    expect(fus().filter((r) => r.status === 'pending')).toEqual([]);   // our ask cooldown
    expect(env.ctl.followUpGateFor('U100').gate).toBe('OUR_NOTE_COOLDOWN');
    expect(F.cs.ledgerFor('U100', EP).filter((l) => l.source === 'thread' && l.channel === 'decisiv').length).toBe(1);
    env.clock.t = noteAt + 48 * H + 5 * MIN;
    pass();
    const next = fus().find((r) => r.status === 'pending');
    expect(next).toBeTruthy();
    expect(next.followup_id).not.toBe(first.followup_id);
    expect(next.repeat).toMatchObject({ n: 2 });
    expect(renderRow(next)).toMatch(/2ND REQUEST - LAST ASKED 11\/28/);
  });

  it('a dealer update after staged_at -> superseded', () => {
    setup();
    pass();
    const id = one().followup_id;
    env.world.rows[0].offsiteFacts = {
      facts: [etrFact('2026-11-26', at(24, 9)), etrFact('2026-12-05', NOW + H)],
      events: [{ source: 'decisiv', side: 'dealer', via: 'note', author: 'Pat Advisor', at: iso(NOW + H) }],
    };
    env.clock.advance(2 * H);
    pass();
    expect(F.cs.followUpById(id)).toMatchObject({ status: 'superseded', close_reason: 'offsite_update' });
  });

  it('FEAT-2 fix: a pending decisionNeeded closes sent_seen on our next Decisiv note and is not staged again', () => {
    setup();
    env.world.docs.canonicalState = { units: { U100: { decisionRequired: true, decisionQuestion: 'Approve the supplement?' } } };
    pass();
    const dn = fus().find((r) => r.action === 'decisionNeeded');
    expect(dn).toMatchObject({ status: 'pending' });
    expect(env.ctl.followUpGateFor('U100')).toMatchObject({ gate: 'WE_OWE_DECISION', gateDetail: 'decision_needed' });
    env.world.rows[0].asistNotes = utcLine(NOW + 10 * MIN, US, 'Supplement approved, please proceed');
    env.clock.advance(15 * MIN);
    pass();
    expect(F.cs.followUpById(dn.followup_id)).toMatchObject({ status: 'sent_seen', close_reason: 'our_note' });
    env.clock.advance(5 * MIN);
    pass();
    expect(fus().filter((r) => r.action === 'decisionNeeded').map((r) => r.status)).toEqual(['sent_seen']);
  });

  it('FEAT-1: a newer dealer update also supersedes a pending updateRequestRelay', () => {
    const dtnaOnly = mkRow('U100', { asistSrUrl: '', offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '1234567', vendorWorkOrderId: '' });
    setup({ rows: [dtnaOnly], autopilot: { followUp: { actions: { offsiteUpdate: { mode: 'off' }, updateRequestRelay: { mode: 'approval' } } } } });
    pass();
    const r = one();
    expect(r).toMatchObject({ action: 'updateRequestRelay', status: 'pending' });
    env.world.rows[0].offsiteFacts = {
      facts: [etrFact('2026-11-26', at(24, 9)), etrFact('2026-12-05', NOW + H)],
      events: [{ source: 'decisiv', side: 'dealer', via: 'note', author: 'Pat Advisor', at: iso(NOW + H) }],
    };
    env.clock.advance(2 * H);
    pass();
    expect(F.cs.followUpById(r.followup_id)).toMatchObject({ status: 'superseded', close_reason: 'offsite_update' });
  });

  it('pendingExpiryHours (72 h) -> expired, and the same fingerprint is not re-staged inside the 24 h gap', () => {
    setup();
    pass();
    const id = one().followup_id;
    env.clock.t = NOW + 73 * H;
    pass();
    expect(F.cs.followUpById(id)).toMatchObject({ status: 'expired', close_reason: 'pending_expiry' });
    env.clock.advance(H);
    pass();
    expect(one().status).toBe('expired');
  });

  it('unit up -> closed / not_down; down again on the same WR -> pending on the next tick (no gap)', () => {
    setup();
    pass();
    const id = one().followup_id;
    env.world.rows = [upRow('U100')];
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(id)).toMatchObject({ status: 'closed', close_reason: 'not_down' });
    expect(env.ctl.followUpGateFor('U100')).toBe(null);
    env.world.rows = [mkRow()];
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(id).status).toBe('pending');
  });

  it('a new WR -> closed / episode_changed; a unit missing from one load keeps its row and gate entry', () => {
    setup({ rows: [mkRow(), mkRow('U101')] });
    pass();
    const a = one('U100').followup_id;
    const b = one('U101').followup_id;
    env.world.rows = [mkRow('U100', { workRequestId: 'wr-2' })];
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(a)).toMatchObject({ status: 'closed', close_reason: 'episode_changed' });
    expect(F.cs.followUpById(b).status).toBe('pending');
    expect(env.ctl.followUpGateFor('U101')).not.toBe(null);
  });
});

describe('FEAT-3 item 5: follow-ups keyed on the journey, not the flipping primary WR', () => {
  const L5 = require('../src/autopilot/fu-ledger');
  const OF5 = require('../src/autopilot/offsite-followup');
  const REPAIR = '983a3fb5-0000-4000-8000-000000000001';
  const TOW = '750793ca-0000-4000-8000-000000000002';
  const EST5 = 'https://volvopg.asist.decisiv.net/fleet/estimates/21503087';
  const JID = 'U321908:202611200000';
  const QAT = at(27, 15);
  const journey = () => ({ id: JID, openedAt: at(20, 0), trackedWrId: REPAIR, members: [{ wrId: REPAIR, kind: 'dealer' }, { wrId: TOW, kind: 'tow' }], handoffs: [] });
  // 321908 shape: a dealer note asks us to approve; the primary flips between the repair WR and its tow WR.
  const row5 = (wr, withJourney) => mkRow('U321908', Object.assign({
    workRequestId: wr, asistSrUrl: EST5,
    asistNotes: utcLine(QAT, 'Pat Advisor (Example Truck Center)', 'Please approve the estimate so we can proceed'),
  }, withJourney === false ? {} : { journey: journey() }));
  const qs = () => fus('U321908').filter((r) => r.action === 'dealerQuestion');
  const legacyFp = (r) => L5.sha1(REPAIR + ':21503087|dealerQuestion|note|' + r.note_at + '|' + r.note_sha);
  const preDeploy = () => {
    // A pass on the old row shape (no journey) stages the question under the legacy WR key; the row is then
    // given the pre-deploy fingerprint (episode key in the hash), exactly as the previous build wrote it.
    setup({ rows: [row5(REPAIR, false)] });
    pass();
    const q = qs()[0];
    expect(q).toMatchObject({ status: 'pending', episode_key: REPAIR + ':21503087' });
    F.engine.prepare('UPDATE ap_followup SET fingerprint = ? WHERE followup_id = ?').run(legacyFp(q), q.followup_id);
    return q;
  };

  it('journeyKeyOf: J:<journey id> with a journey; the legacy WR key without one; legacyKeysOf lists every member WR', () => {
    expect(OF5.journeyKeyOf(row5(REPAIR))).toBe('J:' + JID);
    expect(OF5.journeyKeyOf(row5(TOW))).toBe('J:' + JID);
    expect(OF5.journeyKeyOf(row5(REPAIR, false))).toBe(REPAIR + ':21503087');
    expect(OF5.journeyKeyOf(mkRow())).toBe(EP);
    expect(OF5.legacyKeysOf(row5(TOW))).toEqual([TOW + ':*', REPAIR + ':*']);
    expect(OF5.legacyKeysOf(mkRow())).toEqual([]);
  });

  it('321908 replay: primary 983a3fb5 -> 750793ca -> 983a3fb5 with the same journey id: no episode_changed close, one question, one DM', () => {
    setup({ rows: [row5(REPAIR)] });
    pass();
    const q = qs();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ status: 'pending', episode_key: 'J:' + JID });
    const upd = fus('U321908').find((r) => r.action === 'updateRequest');
    expect(F.cs.listDmDue().map((r) => r.followup_id)).toEqual([q[0].followup_id]);
    expect(F.cs.markDelivered(q[0].followup_id, { at: NOW + MIN, channel: 'justme' })).toBe(true);   // the one DM
    for (const wr of [TOW, REPAIR]) {
      env.world.rows = [row5(wr)];
      env.clock.advance(5 * MIN);
      pass();
    }
    const all = fus('U321908');
    expect(all.filter((r) => r.close_reason === 'episode_changed')).toEqual([]);
    expect(qs().map((r) => [r.followup_id, r.status])).toEqual([[q[0].followup_id, 'sent_dm']]);
    expect(F.cs.listDmDue()).toEqual([]);
    // G3b stages only the question on this row, so no updateRequest card exists (pre-deploy cards: next tests).
    expect(upd).toBeUndefined();
    expect(fus('U321908').map((r) => r.action)).toEqual(['dealerQuestion']);
  });

  it('a pre-deploy updateRequest card under wr-1:900100 keeps its row (id, fingerprint, staged_at) across the switch and a WR flip', () => {
    setup({ rows: [mkRow('U100')] });
    pass();
    const first = one();
    expect(first).toMatchObject({ action: 'updateRequest', status: 'pending', episode_key: EP });
    const jr = { id: 'U100:202611100800', members: [{ wrId: 'wr-1' }, { wrId: 'wr-2' }] };
    for (const wr of ['wr-1', 'wr-2', 'wr-1']) {
      env.world.rows = [mkRow('U100', { workRequestId: wr, journey: jr })];
      env.clock.advance(5 * MIN);
      pass();
      expect(fus().map((r) => [r.followup_id, r.status, r.episode_key, r.fingerprint, r.staged_at]))
        .toEqual([[first.followup_id, 'pending', 'J:U100:202611100800', first.fingerprint, first.staged_at]]);
    }
    expect(fus().filter((r) => r.close_reason === 'changed' || r.close_reason === 'episode_changed')).toEqual([]);
  });

  it('a fleet rebuilt by another writer (no rt store) carries the journey forward, so the J: rows stay open', () => {
    const JR = require('../src/repair-timeline/journey');
    setup({ rows: [row5(REPAIR)] });
    pass();
    const q = qs();
    expect(q.map((r) => [r.status, r.episode_key])).toEqual([['pending', 'J:' + JID]]);
    // The standby / load-via-api writers rebuild the rows without row.journey; stampRows carries it forward.
    const fresh = [row5(TOW, false)];
    expect(JR.stampRows(fresh, { rtStore: { ready: () => false }, prevRows: env.world.rows })).toBe(1);
    expect(fresh[0].journey).toEqual(journey());
    env.world.rows = fresh;
    env.clock.advance(5 * MIN);
    pass();
    expect(fus('U321908').filter((r) => r.close_reason === 'episode_changed')).toEqual([]);
    expect(qs().map((r) => [r.followup_id, r.status, r.episode_key])).toEqual([[q[0].followup_id, 'pending', 'J:' + JID]]);
  });

  it('a pre-deploy open row under 983a3fb5:21503087 is re-keyed to the journey key, not closed, and stays the one question', () => {
    const q = preDeploy();
    env.world.rows = [row5(REPAIR)];
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(q.followup_id)).toMatchObject({ status: 'pending', episode_key: 'J:' + JID, fingerprint: legacyFp(q), staged_at: q.staged_at });
    expect(qs()).toHaveLength(1);
    expect(fus('U321908').filter((r) => r.close_reason === 'episode_changed')).toEqual([]);
    // the tow flip right after the deploy changes nothing
    env.world.rows = [row5(TOW)];
    env.clock.advance(5 * MIN);
    pass();
    expect(qs().map((r) => [r.followup_id, r.status])).toEqual([[q.followup_id, 'pending']]);
  });

  it('a question DM\'d before the deploy is not staged (or DM\'d) again under the journey key', () => {
    const q = preDeploy();
    expect(F.cs.markDelivered(q.followup_id, { at: NOW + MIN, channel: 'justme' })).toBe(true);
    for (const wr of [REPAIR, TOW, REPAIR]) {
      env.world.rows = [row5(wr)];
      env.clock.advance(5 * MIN);
      pass();
    }
    expect(qs().map((r) => [r.followup_id, r.status])).toEqual([[q.followup_id, 'sent_dm']]);
    expect(F.cs.listDmDue()).toEqual([]);
  });

  it('ledger rows written under the legacy WR key still count after the switch (our note cooldown holds)', () => {
    setup({ rows: [mkRow('U100')] });
    pass();
    const first = one();
    const noteAt = NOW + 10 * MIN;
    env.world.rows[0].asistNotes = utcLine(noteAt, US, renderRow(first));
    env.clock.advance(15 * MIN);
    pass();
    expect(F.cs.followUpById(first.followup_id).status).toBe('sent_seen');
    expect(F.cs.ledgerFor('U100', EP).filter((l) => l.source === 'thread').length).toBe(1);
    // the deploy: the same unit now carries a journey; the thread ledger row keyed wr-1:900100 still gates the next ask
    env.world.rows = [Object.assign({}, env.world.rows[0], { journey: { id: 'U100:202611100800', members: [{ wrId: 'wr-1' }] } })];
    env.clock.advance(5 * MIN);
    pass();
    expect(fus().filter((r) => r.status === 'pending')).toEqual([]);
    expect(env.ctl.followUpGateFor('U100')).toMatchObject({ gate: 'OUR_NOTE_COOLDOWN', episodeKey: 'J:U100:202611100800' });
  });
});

describe('fleet guard (FLEET_STALE)', () => {
  it('rows [] -> no row change and lastPass.skipped; row back -> the same followup_id still pending, same staged_at; red freshness skips', () => {
    setup();
    pass();
    const first = one();
    env.world.rows = [];
    env.clock.advance(5 * MIN);
    expect(pass()).toMatchObject({ ok: true, changed: false, lastPass: { skipped: 'FLEET_STALE' } });
    expect(one()).toMatchObject({ followup_id: first.followup_id, status: 'pending', updated_at: first.updated_at });
    expect(env.ap.status().followUp.lastPass).toMatchObject({ skipped: 'FLEET_STALE' });
    env.world.rows = [mkRow()];
    env.clock.advance(5 * MIN);
    pass();
    expect(one()).toMatchObject({ followup_id: first.followup_id, status: 'pending', staged_at: NOW });
    env.world.ffLevel = 'red';
    env.world.rows = [upRow('U100')];
    pass();
    expect(one().status).toBe('pending');
    expect(env.ctl.followUpLastPass().skipped).toBe('FLEET_STALE');
  });
});

describe('modes, global shadow, business hours, disabled', () => {
  it('off -> no row; shadow -> shadow row; approval -> pending; and back to shadow', () => {
    setup();
    setFu({ actions: { updateRequest: { mode: 'off' } } });
    pass();
    expect(fus()).toEqual([]);
    setFu({ actions: { updateRequest: { mode: 'shadow' } } });
    pass();
    const id = one().followup_id;
    expect(one().status).toBe('shadow');
    setFu({ actions: { updateRequest: { mode: 'approval' } } });
    pass();
    expect(F.cs.followUpById(id).status).toBe('pending');
    setFu({ shadow: true });
    pass();
    expect(F.cs.followUpById(id).status).toBe('shadow');
  });

  it('business hours: outside the window no new pending dealer item; a shadow row still is created', () => {
    setup();
    setFu({ businessHours: { enabled: true, start: 7, end: 18, days: [1, 2, 3, 4, 5] } });   // Saturday
    pass();
    expect(fus()).toEqual([]);
    setFu({ shadow: true });
    pass();
    expect(one().status).toBe('shadow');
  });

  it('followUp.enabled:false closes open rows once as closed / disabled; the next tick writes nothing; re-enabled -> re-staged', () => {
    setup();
    pass();
    const id = one().followup_id;
    setFu({ enabled: false });
    expect(pass().changed).toBe(true);
    expect(F.cs.followUpById(id)).toMatchObject({ status: 'closed', close_reason: 'disabled' });
    expect(F.cs.metaGet('fu_disabled_closed')).toBe(String(NOW));
    const prep = vi.spyOn(F.engine, 'prepare');
    env.clock.advance(5 * MIN);
    expect(pass().changed).toBe(false);
    expect(prep.mock.calls.map((c) => String(c[0])).filter((q) => /^\s*(INSERT|UPDATE|DELETE)/i.test(q) && /ap_followup|ap_fu_/.test(q))).toEqual([]);
    prep.mockRestore();
    setFu({ enabled: true });
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(id).status).toBe('pending');
    expect(F.cs.metaGet('fu_disabled_closed')).toBe(null);
  });
});

describe('proposalText, 28 down units, restart', () => {
  it('a caseless DTNA-only off-site unit with a Relay WR -> one updateRequestRelay row; relay mode off -> none; dismiss via unit:<U>', () => {
    const dtna = mkRow('U301', { asistSrUrl: '', offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '1234567', vendorWorkOrderId: '' });
    setup({ rows: [dtna] });
    setFu({ actions: { updateRequestRelay: { mode: 'off' } } });
    pass();
    expect(fus('U301')).toEqual([]);
    setFu({ actions: { updateRequestRelay: { mode: 'approval' } } });
    pass();
    const p = one('U301');
    expect(p).toMatchObject({ action: 'updateRequestRelay', status: 'pending', case_id: null });
    expect(p.ref).toMatchObject({ refMode: 'relay', wrId: dtna.workRequestId });
    expect(p.why).toContain('DTNA case not pulled');
    expect(env.ap.review('unit:U301', 'dismiss-followup:updateRequestRelay')).toEqual({ ok: true, followupId: p.followup_id, status: 'dismissed' });
  });

  it('a caseless DTNA-only off-site unit with no Relay WR -> one proposalText row; mode off -> none; dismiss via unit:<U>', () => {
    const dtna = mkRow('U300', { workRequestId: '', asistSrUrl: '', offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '1234567', vendorWorkOrderId: '' });
    setup({ rows: [dtna] });
    setFu({ actions: { proposalText: { mode: 'off' } } });
    pass();
    expect(fus('U300')).toEqual([]);
    setFu({ actions: { proposalText: { mode: 'approval' } } });
    pass();
    const p = one('U300');
    expect(p).toMatchObject({ action: 'proposalText', status: 'pending', case_id: null });
    expect(renderRow(p)).toMatch(/^REF: DTNA CASE 1234567$/m);
    expect(env.ap.review('unit:U300', 'dismiss-followup:proposalText')).toEqual({ ok: true, followupId: p.followup_id, status: 'dismissed' });
  });

  it('28 down rows with maxCasesPerTick 3 and 2 open cases: all evaluated in one pass, ap_case unchanged, caseless items have case_id null', () => {
    const rows = Array.from({ length: 28 }, (_, i) => mkRow('U' + (100 + i)));
    setup({ rows, autopilot: { maxCasesPerTick: 3 } });
    const c1 = F.seedCase('U100').caseId;
    const c2 = F.seedCase('U101').caseId;
    const before = apCase();
    const r = pass();
    expect(r.lastPass).toMatchObject({ downEvaluated: 28, pendingNoCase: 26 });
    for (const row of rows) expect(env.ctl.followUpGateFor(row.equipmentId), row.equipmentId).not.toBe(null);
    expect(apCase()).toEqual(before);
    expect(one('U100').case_id).toBe(c1);
    expect(one('U101').case_id).toBe(c2);
    expect(one('U127').case_id).toBe(null);
    // A case opening later fills case_id on the next pass.
    const c3 = F.seedCase('U127').caseId;
    env.clock.advance(5 * MIN);
    pass();
    expect(one('U127').case_id).toBe(c3);
  });

  it('restart: a new createAutopilot on the same DB has no gate entry yet and does not re-stage the same fingerprint', () => {
    setup();
    pass();
    const id = one().followup_id;
    const world = env.world;
    const env2 = setup({ keepDb: true, world, clock: F.clock(NOW + 10 * MIN) });
    expect(env2.ctl.followUpGateFor('U100')).toBe(null);
    pass(env2);
    expect(one()).toMatchObject({ followup_id: id, status: 'pending', staged_at: NOW });
    expect(env2.ctl.followUpGateFor('U100')).not.toBe(null);
  });
});

describe('judge wait (§B10 via the facade)', () => {
  it('wait -> watching across 3 unchanged ticks, followUpJudgeable returns nothing for it; reopened as pending after revisit_at', () => {
    setup();
    pass();
    const id = one().followup_id;
    const j = env.ap.followUpJudgeable({ limit: 10 });
    expect(j.ok).toBe(true);
    expect(j.items.map((x) => x.followup_id)).toEqual([id]);
    expect(env.ap.applyFollowUpJudgment(id, { decision: 'wait', revisitDate: '2026-11-30', reason: 'dealer said Monday' })).toEqual({ ok: true, status: 'watching' });
    for (let i = 0; i < 3; i++) { env.clock.advance(5 * MIN); pass(); }
    expect(F.cs.followUpById(id)).toMatchObject({ status: 'watching', revisit_at: at(30, 8) });
    env.clock.advance(11 * MIN);
    expect(env.ap.followUpJudgeable({ limit: 10 }).items).toEqual([]);
    env.clock.t = at(30, 9);
    pass();
    expect(F.cs.followUpById(id)).toMatchObject({ status: 'pending', judged_at: null });
  });
});

describe('read paths and dismiss (§B13)', () => {
  it('getCase.followUps / followUpGate, listCases.followUpPending, status().followUp', () => {
    setup();
    const caseId = F.seedCase('U100').caseId;
    pass();
    const g = env.ap.getCase(caseId);
    expect(g.followUps.map((r) => r.action)).toEqual(['updateRequest']);
    expect(g.followUpGate).toMatchObject({ decision: 'stage', caseId });
    expect(env.ap.listCases({}).items.find((c) => c.case_id === caseId).followUpPending).toBe('updateRequest');
    const s = env.ap.status().followUp;
    expect(s).toMatchObject({ enabled: true, downEvaluated: 1, pendingNoCase: 0, justMeChannel: null, aiToday: 0, aiDailyMax: 60 });
  });

  it('a store without pendingFollowUpUnits still lists cases (followUpPending null)', () => {
    F.freshDb('fupass');
    const fake = new Proxy(F.cs, { get(t, p) { return p === 'pendingFollowUpUnits' ? undefined : t[p]; } });
    setup({ keepDb: true, mkEnv: { caseStore: fake } });
    F.seedCase('U100');
    const r = env.ap.listCases({});
    expect(r.ok).toBe(true);
    expect(r.items[0].followUpPending).toBe(null);
  });

  it('listUnits({ followUp: true }) returns only units with open rows, with followUps and followUpGate; pendingNoCase counts caseless units', async () => {
    setup({ rows: [mkRow(), upRow('U200')] });
    await env.ap.runOnce();
    const all = env.ap.listUnits({});
    expect(all.items.map((u) => u.unit_id).sort()).toEqual(['U100', 'U200']);
    const only = env.ap.listUnits({ followUp: true });
    expect(only.items.map((u) => u.unit_id)).toEqual(['U100']);
    expect(only.items[0].followUps.length).toBe(1);
    expect(only.items[0].followUpGate).toMatchObject({ decision: 'stage' });
    expect(env.ap.status().followUp.pendingNoCase).toBe(1);
  });

  it('dismiss via unit:<UNIT> and via caseId -> dismissed + a ledger dismissed row; no open row -> NOT_FOUND; not re-staged', () => {
    setup({ rows: [mkRow(), mkRow('U101')] });
    const caseId = F.seedCase('U101').caseId;
    pass();
    const a = one('U100');
    expect(env.ap.review('unit:U100', 'dismiss-followup:updateRequest', 'handled by phone')).toEqual({ ok: true, followupId: a.followup_id, status: 'dismissed' });
    expect(F.cs.followUpById(a.followup_id)).toMatchObject({ status: 'dismissed', close_reason: 'handled by phone' });
    const l = F.cs.ledgerFor('U100', EP).find((x) => x.source === 'autopilot');
    expect(l).toMatchObject({ status: 'dismissed', source_ref: a.followup_id, channel: 'decisiv', what: 'asks' });
    expect(env.ap.review('unit:U100', 'dismiss-followup:updateRequest')).toEqual({ ok: false, code: 'NOT_FOUND' });
    const b = one('U101');
    expect(env.ap.review(caseId, 'dismiss-followup:updateRequest').status).toBe('dismissed');
    expect(F.cs.followUpById(b.followup_id).status).toBe('dismissed');
    expect(env.ap.review('ap_0123456789abcdef', 'dismiss-followup:updateRequest')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(env.ap.review('unit:U100', 'dismiss-followup:completeFlag')).toEqual({ ok: false, code: 'INVALID_INPUT' });
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(a.followup_id).status).toBe('dismissed');
    expect(fus('U100').filter((r) => r.status === 'pending')).toEqual([]);
  });
});

describe('facade (§B12.4)', () => {
  it('reserveFollowUpAi refuses at aiDailyMax and counts per local date', () => {
    setup();
    setFu({ aiDailyMax: 2 });
    expect(env.ap.reserveFollowUpAi()).toEqual({ ok: true });
    expect(env.ap.reserveFollowUpAi()).toEqual({ ok: true });
    expect(env.ap.reserveFollowUpAi()).toEqual({ ok: false, code: 'AI_CAP' });
    expect(F.cs.metaGet('fu_ai_calls:2026-11-28')).toBe('2');
    expect(env.ap.status().followUp.aiToday).toBe(2);
    env.clock.advance(DAY);
    expect(env.ap.reserveFollowUpAi()).toEqual({ ok: true });
    expect(F.cs.metaGet('fu_ai_calls:2026-11-29')).toBe('1');
  });

  it('master off or followUp off -> DISABLED with no ap_* SQL; invalid inputs -> INVALID_INPUT', () => {
    setup();
    expect(env.ap.recordJustMeChannel({ id: 'X1', name: 'just me' })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(env.ap.recordJustMeChannel({ id: 'C0123456', name: 'x'.repeat(81) })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(env.ap.status().followUp.justMeChannel).toBe(null);
    expect(env.ap.recordJustMeChannel({ id: 'C0123456', name: 'just-me' })).toEqual({ ok: true });
    expect(env.ap.status().followUp.justMeChannel).toEqual({ id: 'C0123456', name: 'just-me', at: NOW });
    expect(env.ap.applyFollowUpJudgment('nope', { decision: 'send' })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(env.ap.followUpJudgeable({ limit: 0 })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(env.ap.unitRow('U100')).toMatchObject({ ok: true, row: { equipmentId: 'U100' } });
    expect(env.ap.unitRow('NOPE')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(env.ap.followUpConfig().config.aiDailyMax).toBe(60);
    setFu({ enabled: false });
    const prep = vi.spyOn(F.engine, 'prepare');
    const exec = vi.spyOn(F.engine, 'exec');
    for (const fn of ['reserveFollowUpAi', 'followUpJudgeable', 'followUpDmDue', 'reserveFollowUpDm', 'commitmentsNeedingAi', 'followUpConfig', 'followUpPassOnce']) {
      expect(env.ap[fn](), fn).toEqual({ ok: false, code: 'DISABLED' });
    }
    expect(env.ap.unitRow('U100')).toEqual({ ok: false, code: 'DISABLED' });
    expect(env.ap.recordJustMeChannel(null)).toEqual({ ok: false, code: 'DISABLED' });
    const apSql = (spy) => spy.mock.calls.map((c) => String(c[0])).filter((q) => /\bap_/.test(q));
    expect(apSql(prep)).toEqual([]);
    expect(apSql(exec)).toEqual([]);
  });

  it('MF-7: every follow-up facade function is on module.exports and on a createAutopilot() instance', () => {
    setup();
    const AP = require('../src/autopilot');
    const NAMES = ['reserveFollowUpAi', 'followUpJudgeable', 'applyFollowUpJudgment', 'recordJudgeFailure', 'followUpDmDue', 'reserveFollowUpDm',
      'recordDmAttempt', 'markFollowUpDelivered', 'recordWriteLedger', 'commitmentsNeedingAi', 'recordAiCommitment', 'recordJustMeChannel',
      'followUpConfig', 'unitRow', 'followUpPassOnce'];
    for (const n of NAMES) {
      expect(typeof AP[n], 'module.exports.' + n).toBe('function');
      expect(typeof env.ap[n], 'instance.' + n).toBe('function');
    }
    expect(typeof env.ctl.followUpPassOnce).toBe('function');
    expect(typeof env.ctl.followUpGateFor).toBe('function');
  });

  it('DM and judge helpers: reserveFollowUpDm hourly cap, recordWriteLedger write_gate rows only, recordAiCommitment', () => {
    setup();
    setFu({ dmHourlyMax: 1 });
    expect(env.ap.reserveFollowUpDm()).toEqual({ ok: true });
    expect(env.ap.reserveFollowUpDm()).toEqual({ ok: false, code: 'DM_CAP' });
    env.clock.advance(H);
    expect(env.ap.reserveFollowUpDm()).toEqual({ ok: true });
    const row = { unit_id: 'U100', episode_key: EP, channel: 'decisiv', what: 'asks', fp: 'f1', keys_json: '["ETR"]', status: 'pending', source_ref: 'w1', at: NOW };
    expect(env.ap.recordWriteLedger([Object.assign({ source: 'write_gate' }, row), Object.assign({ source: 'thread' }, row, { source_ref: 'x' })])).toEqual({ ok: true, changed: 1 });
    expect(env.ap.recordWriteLedger('x')).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(env.ap.recordAiCommitment('', null)).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(env.ap.recordAiCommitment('k', { dueAt: 'x' })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(env.ap.recordAiCommitment('missing', null)).toEqual({ ok: false });
  });
});

describe('Part C: the board read (followUpBoard, gate summary) and settings applied on the next pass', () => {
  it('evaluate returns the dealer-facing summary; followUpGatesAll lists it; followUpBoard returns items, gates and sentToday', () => {
    setup({ rows: [mkRow(), upRow('U200')] });
    pass();
    const ev = require('../src/autopilot/offsite-followup').evaluate({ row: mkRow(), now: NOW, cfg: {} });
    expect(ev.summary).toMatchObject({ stage: 'repair', stageLabel: 'IN REPAIR', etr: '2026-11-26', etrMissed: true, dealerName: 'Example Truck Center',
      component: 'Engine', refMode: 'dealer', refUrl: EST_URL, dtnaCaseId: null });
    const gates = env.ctl.followUpGatesAll();
    expect(gates.map((g) => g.unit)).toEqual(['U100']);
    expect(gates[0]).toMatchObject({ unit: 'U100', decision: 'stage', summary: { stageLabel: 'IN REPAIR', etrMissed: true } });
    const b = env.ap.followUpBoard();
    expect(b).toMatchObject({ ok: true, enabled: true, sentToday: 0, recent: [] });
    expect(b.items.map((r) => [r.unit_id, r.action, r.status])).toEqual([['U100', 'updateRequest', 'pending']]);
    expect(b.gates[0].summary.dealerName).toBe('Example Truck Center');
    setFu({ enabled: false });
    expect(env.ap.followUpBoard()).toEqual({ ok: true, enabled: false, items: [], recent: [], gates: [], sentToday: 0 });
  });
  it('a staleHours change applies on the next pass with no restart (DEALER_FRESH watch at 168 h, staged at 24 h)', () => {
    setup();
    setFu({ staleHours: 168 });
    pass();
    expect(env.ctl.followUpGateFor('U100')).toMatchObject({ decision: 'watch', gate: 'DEALER_FRESH' });
    expect(fus().filter((r) => r.status === 'pending')).toEqual([]);
    setFu({ staleHours: 24 });
    pass();
    expect(env.ctl.followUpGateFor('U100')).toMatchObject({ decision: 'stage' });
    expect(one().status).toBe('pending');
  });
});

describe('FEAT-4 item 7: the arrival request through the pass (approval default, journeyKey|arrival, MF-11)', () => {
  const ARR = at(27, 14, 5);
  // A fresh unit with a Relay Garage WR and no Decisiv ref: no dealer stage, no estimate, only a dealer ETR fact.
  const arrRow = (extra) => mkRow('U100', Object.assign({ asistSrUrl: '', offsiteStage: '', offsiteStageSince: null, estimateStatus: '',
    rtLocation: { cls: 'AT_DEALER', source: 'AAP GPS', fixAt: ARR, everAtDealer: true, arrivedAt: ARR } }, extra || {}));
  const arr = (a) => fus().filter((r) => r.action === a);
  it('one pending arrivalRequest on the Relay WR; a later arrivedAt keeps the same row; a later-day Relay post of ours closes it sent_seen and it is not staged again', () => {
    setup({ rows: [arrRow({ fullConversation: '11/26 - zsantiag: tow requested to dealer' })] });
    pass();
    const a = arr('arrivalRequest');
    expect(a.length).toBe(1);
    expect(a[0]).toMatchObject({ status: 'pending', template: 'ARRIVAL_DIAG_ETA', episode_key: 'wr-1:none', staged_at: NOW, ref: { refMode: 'relay', wrId: 'wr-1' } });
    expect(a[0].facts.arrivedAt).toBe(ARR);
    expect(arr('arrivalOffsiteUpdate')).toEqual([]);
    expect(arr('arrivalDealerNote')).toEqual([]);
    // A GPS flap re-arrival 5 h later: same fingerprint, same open row (no 'changed' close, no second row).
    env.clock.advance(5 * MIN);
    env.world.rows[0].rtLocation = { cls: 'AT_DEALER', source: 'AAP GPS', fixAt: ARR + 5 * H, everAtDealer: true, arrivedAt: ARR + 5 * H };
    pass();
    expect(arr('arrivalRequest')).toEqual([expect.objectContaining({ followup_id: a[0].followup_id, status: 'pending', fingerprint: a[0].fingerprint, staged_at: NOW })]);
    env.clock.t = at(29, 13);
    env.world.lastOkAt = env.clock.t - H;
    env.world.rows[0].fullConversation = '11/29 - zsantiag: unit checked in at dealer\n11/26 - zsantiag: tow requested to dealer';
    pass();
    expect(F.cs.followUpById(a[0].followup_id)).toMatchObject({ status: 'sent_seen', close_reason: 'our_note' });
    env.clock.advance(5 * MIN);
    env.world.lastOkAt = env.clock.t - H;
    pass();
    expect(arr('arrivalRequest').map((r) => r.status)).toEqual(['sent_seen']);
  });
  it('a Decisiv-routed arrivalRequest survives a later-day Relay comment of ours (only the routed channel covers it)', () => {
    setup({ rows: [arrRow({ asistSrUrl: EST_URL, fullConversation: '11/26 - zsantiag: tow requested to dealer' })] });
    pass();
    const a = arr('arrivalRequest');
    expect(a.length).toBe(1);
    expect(a[0]).toMatchObject({ status: 'pending', ref: { refMode: 'dealer' } });
    env.clock.t = at(29, 13);
    env.world.lastOkAt = env.clock.t - H;
    env.world.rows[0].fullConversation = '11/29 - zsantiag: unit checked in at dealer\n11/26 - zsantiag: tow requested to dealer';
    pass();
    expect(arr('arrivalRequest')).toEqual([expect.objectContaining({ followup_id: a[0].followup_id, status: 'pending' })]);
  });
  it('the dismiss decision is accepted and writes a Relay ledger row; a unit already at the dealer stages nothing', () => {
    setup({ rows: [arrRow()] });
    pass();
    expect(arr('arrivalRequest')[0].status).toBe('pending');
    expect(env.ap.review('unit:U100', 'dismiss-followup:arrivalRequest').status).toBe('dismissed');
    const led = F.cs.ledgerFor('U100', 'wr-1:none').filter((l) => l.source === 'autopilot').map((l) => [l.channel, l.status]);
    expect(led).toEqual([['relay', 'dismissed']]);
    setup({ rows: [arrRow({ offsiteStage: 'repair', offsiteStageSince: iso(at(24, 9)) })] });
    pass();
    expect(fus().filter((r) => /^arrival/.test(r.action))).toEqual([]);
  });
  it('an open arrivalOffsiteUpdate / arrivalDealerNote row from before the change closes through the normal !it path', () => {
    setup({ rows: [arrRow()] });
    for (const action of ['arrivalOffsiteUpdate', 'arrivalDealerNote']) {
      F.cs.upsertFollowUp({ action, template: action === 'arrivalDealerNote' ? 'STATUS_CHECK' : 'OFFSITE_UPDATE', asks: [], confirmAsks: [], facts: { arrivedAt: ARR },
        ref: { refMode: 'relay' }, why: [], episodeKey: 'wr-1:none', fingerprint: 'old-' + action, escalate: false },
      { unitId: 'U100', caseId: null, mode: 'shadow', newEvidenceAt: null, now: NOW - H, restageGapMs: DAY, resolver: { lastOffsiteAt: null, lastRelayClaimAt: null, norm: null } });
    }
    expect(arr('arrivalOffsiteUpdate').map((r) => r.status)).toEqual(['shadow']);
    pass();
    for (const action of ['arrivalOffsiteUpdate', 'arrivalDealerNote']) expect(arr(action).map((r) => r.status)).toEqual(['closed']);
    expect(arr('arrivalRequest').length).toBe(1);
  });
});
describe('repair timeline §11.2: AWAITING_TOW closes a pending COMPLETE_FLAG on the next pass (320170)', () => {
  it('a completeFlag staged while the record read "ready" closes once the unit reads as awaiting its tow', () => {
    const NOW2 = U320170.NOW;
    const ready = { ...U320170.row({ assetType: 'tractor', offsiteStage: 'ready', offsiteStageSince: '2026-11-29T15:00:00.000Z' }) };
    setup({ clock: F.clock(NOW2), world: F.mkWorld({ rows: [ready], lastOkAt: NOW2 - H }) });
    env.ctl.followUpPassOnce({ now: NOW2 });
    const flag = fus('320170').find((r) => r.action === 'completeFlag');
    expect(flag).toMatchObject({ status: 'pending', gate: 'REPAIR_COMPLETE', episode_key: '2face927-fdc4-41e0-8150-929d0d2255eb:none' });
    env.world.rows = [U320170.row({ assetType: 'tractor' })];
    env.ctl.followUpPassOnce({ now: NOW2 + 60000 });
    expect(F.cs.followUpById(flag.followup_id)).toMatchObject({ status: 'closed', close_reason: 'AWAITING_TOW' });
    expect(env.ctl.followUpGateFor('320170')).toMatchObject({ decision: 'watch', gate: 'AWAITING_TOW' });
    expect(fus('320170').filter((r) => r.status === 'pending' && r.action === 'completeFlag')).toEqual([]);
  });
});