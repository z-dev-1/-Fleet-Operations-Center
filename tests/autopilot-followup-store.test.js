// tests/autopilot-followup-store.test.js — off-site follow-up persistence (design §B12.1, §B12.2,
// §B6.3, §B7.3): the three ap_* tables and their indexes, the §B12.2 transition table for both
// mode columns, close helpers, ledger / commitment upserts, judge / DM counters, fu_* meta keys,
// openCasesWithVendorFollowUp, prune, and MF-2 (a new ask cycle after sent_seen re-stages with
// repeat_n 2, then 3; ETR_CONFIRMATION with the same ETR is not re-inserted). Temp SQLite only.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const F = require('./helpers/autopilot-fakes.cjs');
const L = require('../src/autopilot/fu-ledger');

const { cs, engine, schema } = F;
const H = F.H;
const DAY = F.DAY;
const T = F.T0;
const EST = 'https://volvopg.asist.decisiv.net/fleet/estimates/900100';
const EP = 'wr-1:900100';

function spec(o, ctx) {
  const s = Object.assign({
    action: 'updateRequest', template: 'STATUS_CHECK', asks: [{ key: 'CURRENT_STATUS', text: 'CURRENT REPAIR STATUS' }], confirmAsks: [],
    facts: { unit: 'U1', etr: '2026-12-01' }, ref: { refMode: 'dealer', estimateId: '900100', refUrl: EST, caseNo: null }, why: ['template rule x'],
    repeat: null, commitment: null, escalate: false, escalateReason: null, episodeKey: EP,
  }, o || {});
  s.fingerprint = s.fingerprint || L.itemFp(s, Object.assign({ episodeKey: EP, cycleAt: 1 }, ctx || {}));
  return s;
}
const up = (s, o) => cs.upsertFollowUp(s, Object.assign({ unitId: 'U1', caseId: null, mode: 'approval', now: T }, o || {}));
const row = (id) => cs.followUpById(id);
const tables = () => engine.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all().map((r) => r.name);

beforeEach(() => { F.freshDb('fustore'); schema.ensureSchema(); });

describe('schema (§B12.1)', () => {
  it('the three tables and their seven indexes exist on a fresh DB; SCHEMA_VERSION stays 2', () => {
    const names = tables();
    for (const t of ['ap_followup', 'ap_fu_ledger', 'ap_fu_commitment', 'ux_ap_followup_open', 'ux_ap_followup_fp', 'ix_ap_followup_case',
      'ix_ap_followup_unit', 'ux_ap_fu_ledger_ref', 'ix_ap_fu_ledger_unit', 'ix_ap_fu_commitment_unit']) expect(names, t).toContain(t);
    expect(schema.SCHEMA_VERSION).toBe(2);
    expect(cs.getMeta('schema_version')).toBe('2');
  });

  it('an existing v2 DB without the tables gets them on the next ensureSchema (no backup, no version change)', () => {
    engine.exec('DROP TABLE ap_followup; DROP TABLE ap_fu_ledger; DROP TABLE ap_fu_commitment;');
    expect(tables()).not.toContain('ap_followup');
    schema._resetForTests();
    expect(schema.ensureSchema()).toBe(true);
    for (const t of ['ap_followup', 'ap_fu_ledger', 'ap_fu_commitment', 'ux_ap_followup_open']) expect(tables()).toContain(t);
    expect(cs.getMeta('premigration_backup_v2')).toBe(null);
  });
});

describe('upsertFollowUp basics', () => {
  it('inserts pending (approval / auto) or shadow; an upsert refreshes case_id (also to null) and never the fingerprint or asks', () => {
    const s = spec();
    const a = up(s, { caseId: 'ap_0123456789abcdef' });
    expect(a).toMatchObject({ created: true, status: 'pending' });
    expect(row(a.followupId)).toMatchObject({ unit_id: 'U1', case_id: 'ap_0123456789abcdef', action: 'updateRequest', template: 'STATUS_CHECK', episode_key: EP, staged_at: T });
    const b = up(Object.assign({}, s, { facts: { unit: 'U1', etr: '2026-12-01', stage: 'repair' }, asks: [{ key: 'ETR', text: 'X' }] }), { caseId: null, now: T + H });
    expect(b).toMatchObject({ created: false, updated: true, statusChanged: false, followupId: a.followupId, status: 'pending' });
    const r = row(a.followupId);
    expect(r.case_id).toBe(null);
    expect(r.facts.stage).toBe('repair');
    expect(r.asks.map((x) => x.key)).toEqual(['CURRENT_STATUS']);
    expect(r.staged_at).toBe(T);
    // An unchanged refresh writes nothing.
    expect(up(Object.assign({}, s, { facts: r.facts }), { caseId: null, now: T + 2 * H }).updated).toBe(false);
    expect(row(a.followupId).updated_at).toBe(T + H);
    expect(up(spec({ action: 'dealerQuestion', template: 'JUSTME_QUESTION', asks: [] }), { mode: 'shadow' }).status).toBe('shadow');
    expect(up(spec({ action: 'completeFlag', template: 'COMPLETE_FLAG', asks: [] }), { mode: 'auto' }).status).toBe('pending');
  });

  it('the open index allows one open row per unit, episode and action; the fp index one row per fingerprint across statuses', () => {
    const a = up(spec());
    const other = spec({ asks: [{ key: 'ETR', text: 'ETR' }] });
    expect(up(other)).toMatchObject({ created: false, updated: false });
    expect(cs.listFollowUps({ unitId: 'U1' }).length).toBe(1);
    // Another episode of the same action is a separate open row.
    expect(up(spec({ episodeKey: 'wr-2:900100' }, { episodeKey: 'wr-2:900100' })).created).toBe(true);
    cs.closeFollowUp(a.followupId, 'expired', 'pending_expiry', { now: T + H });
    expect(up(other, { now: T + H }).created).toBe(true);
    expect(() => engine.prepare("INSERT INTO ap_followup (followup_id, unit_id, episode_key, action, template, status, facts_json, fingerprint, staged_at, updated_at) VALUES ('fu_x', 'U1', 'e', 'a', 't', 'closed', '{}', ?, 1, 1)").run(row(a.followupId).fingerprint)).toThrow(/UNIQUE/);
  });

  it('rejects a spec without fingerprint / episode / mode', () => {
    expect(() => up(Object.assign(spec(), { fingerprint: '' }))).toThrow(/INVALID_INPUT/);
    expect(() => up(spec(), { mode: 'off' })).toThrow(/INVALID_INPUT/);
    expect(() => cs.upsertFollowUp(spec(), { mode: 'approval', now: T })).toThrow(/INVALID_INPUT/);
  });
});

describe('§B12.2 transition table, both mode columns', () => {
  const GAP = 24 * H;
  const seedStatus = (status, extra) => {
    const a = up(spec());
    engine.prepare('UPDATE ap_followup SET status = ?, closed_at = ?, close_reason = ?, judged_at = ?, revisit_at = ? WHERE followup_id = ?')
      .run(status, (extra && extra.closed_at) ?? null, (extra && extra.close_reason) ?? null, (extra && extra.judged_at) ?? null, (extra && extra.revisit_at) ?? null, a.followupId);
    return a.followupId;
  };
  const again = (mode, o) => up(spec(), Object.assign({ mode, now: T + 2 * H, restageGapMs: GAP }, o || {}));

  it('pending: approval refreshes only; shadow -> shadow', () => {
    const id = seedStatus('pending');
    expect(again('approval')).toMatchObject({ statusChanged: false, status: 'pending' });
    expect(again('shadow')).toMatchObject({ statusChanged: true, status: 'shadow' });
    expect(row(id).staged_at).toBe(T);
  });
  it('watching: refresh only until revisit_at; then approval -> pending with judged_at cleared; shadow stays watching', () => {
    const id = seedStatus('watching', { judged_at: T, revisit_at: T + 10 * H });
    expect(again('approval').status).toBe('watching');
    expect(again('shadow', { now: T + 11 * H }).status).toBe('watching');
    expect(again('approval', { now: T + 11 * H })).toMatchObject({ statusChanged: true, status: 'pending' });
    expect(row(id).judged_at).toBe(null);
  });
  it('shadow: approval -> pending with a new staged_at; shadow refreshes only', () => {
    const id = seedStatus('shadow');
    expect(again('shadow').status).toBe('shadow');
    expect(again('approval')).toMatchObject({ statusChanged: true, status: 'pending' });
    expect(row(id).staged_at).toBe(T + 2 * H);
  });
  for (const st of ['sent_dm', 'sent_seen']) {
    it(st + ': no change in either mode', () => {
      seedStatus(st, { closed_at: T });
      expect(again('approval', { now: T + 10 * DAY })).toMatchObject({ updated: false, status: st });
      expect(again('shadow', { now: T + 10 * DAY })).toMatchObject({ updated: false, status: st });
    });
  }
  for (const st of ['skipped', 'dismissed']) {
    it(st + ': no change until new evidence newer than closed_at / judged_at; then pending (approval) or shadow', () => {
      seedStatus(st, { closed_at: T + H, judged_at: T + H });
      expect(again('approval', { now: T + 30 * DAY, newEvidenceAt: T + H }).status).toBe(st);
      expect(again('approval', { now: T + 30 * DAY }).status).toBe(st);
      expect(again('approval', { newEvidenceAt: T + 90 * 60000 })).toMatchObject({ reopened: true, status: 'pending' });
      seedStatus2(st);
      expect(again('shadow', { newEvidenceAt: T + 90 * 60000 })).toMatchObject({ reopened: true, status: 'shadow' });
    });
  }
  // A second unit with the same spec, for the shadow column of a reopen test.
  function seedStatus2(st) {
    engine.prepare("UPDATE ap_followup SET status = ?, closed_at = ?, judged_at = ? WHERE unit_id = 'U1'").run(st, T + H, T + H);
  }
  for (const [st, reason] of [['expired', 'pending_expiry'], ['superseded', 'offsite_update'], ['closed', 'changed'], ['closed', 'DEALER_FRESH']]) {
    it(st + ' / ' + reason + ': re-staged only after restageGapHours (both modes)', () => {
      const id = seedStatus(st, { closed_at: T, close_reason: reason });
      expect(again('approval', { now: T + GAP - 1 }).status).toBe(st);
      expect(again('shadow', { now: T + GAP - 1 }).status).toBe(st);
      expect(again('shadow', { now: T + GAP })).toMatchObject({ reopened: true, status: 'shadow' });
      engine.prepare('UPDATE ap_followup SET status = ?, closed_at = ?, close_reason = ? WHERE followup_id = ?').run(st, T, reason, id);
      expect(again('approval', { now: T + GAP })).toMatchObject({ reopened: true, status: 'pending' });
      expect(row(id)).toMatchObject({ staged_at: T + GAP, closed_at: null, close_reason: null });
    });
  }
  for (const reason of ['not_down', 'episode_changed', 'disabled']) {
    it('closed / ' + reason + ': re-staged immediately (no gap), both modes', () => {
      const id = seedStatus('closed', { closed_at: T + H, close_reason: reason });
      expect(again('shadow', { now: T + H + 1 }).status).toBe('shadow');
      engine.prepare("UPDATE ap_followup SET status = 'closed', closed_at = ?, close_reason = ? WHERE followup_id = ?").run(T + H, reason, id);
      expect(again('approval', { now: T + H + 1 })).toMatchObject({ reopened: true, status: 'pending' });
    });
  }
});

describe('MF-2: repeat-ask cycles after sent_seen', () => {
  it('stage -> sent_seen -> a new cycleAt fingerprint inserts a new pending row with repeat_n 2, the third cycle repeat_n 3', () => {
    const s1 = spec({}, { cycleAt: T - DAY });
    const a = up(s1);
    expect(cs.closeFollowUp(a.followupId, 'sent_seen', 'our_note', { now: T + H })).toBe(true);
    const s2 = spec({ repeat: { n: 2, lastAskedAt: T + H } }, { cycleAt: T + H });
    expect(s2.fingerprint).not.toBe(s1.fingerprint);
    const b = up(s2, { now: T + 50 * H });
    expect(b).toMatchObject({ created: true, status: 'pending' });
    expect(row(b.followupId)).toMatchObject({ repeat_n: 2, last_asked_at: T + H });
    cs.closeFollowUp(b.followupId, 'sent_seen', 'our_note', { now: T + 51 * H });
    const c = up(spec({ repeat: { n: 3, lastAskedAt: T + 51 * H } }, { cycleAt: T + 51 * H }), { now: T + 100 * H });
    expect(c.created).toBe(true);
    expect(row(c.followupId).repeat).toEqual({ n: 3, lastAskedAt: T + 51 * H });
    expect(cs.listFollowUps({ unitId: 'U1' }).map((r) => r.status).sort()).toEqual(['pending', 'sent_seen', 'sent_seen']);
  });

  it('ETR_CONFIRMATION with the same ETR has the same fingerprint whatever the cycle, so it is not re-inserted after sent_seen', () => {
    const e1 = spec({ template: 'ETR_CONFIRMATION', asks: [{ key: 'ETR_CONFIRM', text: 'CONFIRM' }] }, { cycleAt: T - DAY });
    const e2 = spec({ template: 'ETR_CONFIRMATION', asks: [{ key: 'ETR_CONFIRM', text: 'CONFIRM' }] }, { cycleAt: T + 5 * H });
    expect(e2.fingerprint).toBe(e1.fingerprint);
    const a = up(e1);
    cs.closeFollowUp(a.followupId, 'sent_seen', 'our_note', { now: T + H });
    expect(up(e2, { now: T + 60 * H })).toMatchObject({ created: false, updated: false, status: 'sent_seen' });
    expect(cs.listFollowUps({ unitId: 'U1' }).length).toBe(1);
  });
});

describe('close helpers', () => {
  it('closeFollowUp: allowed statuses only; an invalid status throws INVALID_INPUT; closed rows are not closed again', () => {
    const a = up(spec());
    expect(() => cs.closeFollowUp(a.followupId, 'pending', 'x')).toThrow(/INVALID_INPUT/);
    expect(() => cs.closeFollowUp(a.followupId, 'sent_dm', 'x')).toThrow(/INVALID_INPUT/);
    expect(cs.closeFollowUp(a.followupId, 'dismissed', 'user', { now: T + 1 })).toBe(true);
    expect(cs.closeFollowUp(a.followupId, 'expired', 'x', { now: T + 2 })).toBe(false);
    expect(row(a.followupId)).toMatchObject({ status: 'dismissed', close_reason: 'user', closed_at: T + 1 });
  });

  it('closeFollowUpsNotIn: not_down only for upUnits, episode_changed only for another episode, missing units untouched', () => {
    const u1 = up(spec(), { unitId: 'U1' });
    const u2 = up(spec(), { unitId: 'U2' });
    const u3 = up(spec(), { unitId: 'U3' });
    const u4 = up(spec(), { unitId: 'U4' });
    const n = cs.closeFollowUpsNotIn({ downEpisodes: new Map([['U2', 'wr-9:900100'], ['U3', EP]]), upUnits: new Set(['U1']) }, { now: T + H });
    expect(n).toBe(2);
    expect(row(u1.followupId)).toMatchObject({ status: 'closed', close_reason: 'not_down' });
    expect(row(u2.followupId)).toMatchObject({ status: 'closed', close_reason: 'episode_changed' });
    expect(row(u3.followupId).status).toBe('pending');
    expect(row(u4.followupId).status).toBe('pending');
  });

  it('item 5: an open row under one of the unit\'s legacy WR keys is re-keyed to the journey key, not closed; others still close', () => {
    const J = 'J:U1:202611200000';
    const legacy = up(spec(), { unitId: 'U1' });                                                  // wr-1:900100
    const stranger = up(spec({ episodeKey: 'wr-7:none' }), { unitId: 'U2' });
    const n = cs.closeFollowUpsNotIn({
      downEpisodes: new Map([['U1', J], ['U2', 'J:U2:202611200000']]), upUnits: new Set(),
      legacyKeys: new Map([['U1', ['wr-1:*', 'wr-tow:*']], ['U2', ['wr-8:*']]]),
    }, { now: T + H });
    expect(n).toBe(2);
    expect(row(legacy.followupId)).toMatchObject({ status: 'pending', episode_key: J, staged_at: T, closed_at: null });
    expect(row(stranger.followupId)).toMatchObject({ status: 'closed', close_reason: 'episode_changed' });
    // Already on the journey key: untouched on the next pass.
    expect(cs.closeFollowUpsNotIn({ downEpisodes: new Map([['U1', J]]), upUnits: new Set(), legacyKeys: new Map([['U1', ['wr-1:*']]]) }, { now: T + 2 * H })).toBe(0);
  });

  it('item 5: a legacy row is closed (episode_changed) when the journey key already has an open row of that action', () => {
    const J = 'J:U1:202611200000';
    const cur = up(spec({ episodeKey: J, fingerprint: 'fp-journey' }), { unitId: 'U1' });
    const old = up(spec({ episodeKey: 'wr-1:900100', fingerprint: 'fp-legacy' }), { unitId: 'U1' });
    cs.closeFollowUpsNotIn({ downEpisodes: new Map([['U1', J]]), upUnits: new Set(), legacyKeys: new Map([['U1', ['wr-1:*']]]) }, { now: T + H });
    expect(row(cur.followupId)).toMatchObject({ status: 'pending', episode_key: J });
    expect(row(old.followupId)).toMatchObject({ status: 'closed', close_reason: 'episode_changed' });
  });

  it('item 5: followUpByNote finds the same question (note_at + note_sha) under any of the keys, else null', () => {
    const q = spec({ action: 'dealerQuestion', template: 'JUSTME_QUESTION', asks: [], noteAt: T - H, noteSha: 'abc', fingerprint: 'fp-old' });
    const a = up(q, { unitId: 'U1' });
    cs.markDelivered(a.followupId, { at: T + 1, channel: 'slack' });
    expect(cs.followUpByNote('U1', 'dealerQuestion', T - H, 'abc', ['J:U1:x', 'wr-1:*'])).toMatchObject({ followup_id: a.followupId, status: 'sent_dm', fingerprint: 'fp-old' });
    expect(cs.followUpByNote('U1', 'dealerQuestion', T - H, 'abc', ['J:U1:x', 'wr-2:*'])).toBe(null);
    expect(cs.followUpByNote('U1', 'dealerQuestion', T, 'abc', ['wr-1:*'])).toBe(null);
    expect(cs.followUpByNote('U1', 'decisionNeeded', T - H, 'abc', ['wr-1:*'])).toBe(null);
    expect(cs.followUpByNote('U1', 'dealerQuestion', null, 'abc', ['wr-1:*'])).toBe(null);
  });

  it("closeAllOpenFollowUps('disabled') closes every open row and sets the mark key in the same transaction", () => {
    const a = up(spec(), { unitId: 'U1' });
    const b = up(spec(), { unitId: 'U2', mode: 'shadow' });
    expect(cs.closeAllOpenFollowUps('disabled', { now: T + H, markKey: 'fu_disabled_closed' })).toBe(2);
    expect(row(a.followupId)).toMatchObject({ status: 'closed', close_reason: 'disabled' });
    expect(row(b.followupId).status).toBe('closed');
    expect(cs.metaGet('fu_disabled_closed')).toBe(String(T + H));
  });
});

describe('reads', () => {
  it('listFollowUps (open first), openFollowUpFor, followUpByFp, pendingFollowUpUnits, pendingNoCaseUnits', () => {
    const a = up(spec(), { unitId: 'U1', caseId: null });
    const b = up(spec({ action: 'offsiteUpdate', template: 'OFFSITE_UPDATE', asks: [] }), { unitId: 'U1', caseId: 'ap_0123456789abcdef', now: T + 1 });
    up(spec(), { unitId: 'U2', caseId: 'ap_0123456789abcdee' });
    cs.closeFollowUp(b.followupId, 'sent_seen', 'x', { now: T + 2 });
    expect(cs.listFollowUps({ unitId: 'u1' }).map((r) => r.followup_id)).toEqual([a.followupId, b.followupId]);
    expect(cs.listFollowUps({ unitId: 'U1', openOnly: true }).length).toBe(1);
    expect(cs.openFollowUpFor('U1', 'updateRequest').followup_id).toBe(a.followupId);
    expect(cs.openFollowUpFor('U1', 'offsiteUpdate')).toBe(null);
    expect(cs.followUpByFp('U1', row(b.followupId).fingerprint).status).toBe('sent_seen');
    expect([...cs.pendingFollowUpUnits()].sort()).toEqual([['U1', 'updateRequest'], ['U2', 'updateRequest']]);
    expect(cs.pendingNoCaseUnits()).toEqual(['U1']);
  });

  it('openCasesWithVendorFollowUp reads actionsRequiringApproval[] / recommendedActions[] actionClass; bad JSON counts as false', () => {
    const c1 = F.seedCase('U1').caseId;
    const c2 = F.seedCase('U2').caseId;
    const c3 = F.seedCase('U3').caseId;
    F.seedCase('U4');
    const set = (id, v) => engine.prepare('UPDATE ap_case SET recommendation_json = ? WHERE case_id = ?').run(v, id);
    set(c1, JSON.stringify({ actionsRequiringApproval: [{ actionClass: 'vendor_follow_up' }] }));
    set(c2, JSON.stringify({ recommendedActions: [{ actionClass: 'monitor' }, { actionClass: 'vendor_follow_up' }] }));
    set(c3, '{not json');
    expect([...cs.openCasesWithVendorFollowUp()].sort()).toEqual(['U1', 'U2']);
  });
});

describe('ledger and commitments (§B6.3, §B7.3)', () => {
  const lrow = (o) => Object.assign({ unit_id: 'U1', episode_key: EP, channel: 'decisiv', what: 'asks', fp: 'f1', keys_json: '["ETR"]', status: 'pending', source: 'write_gate', source_ref: 'w1', at: T }, o || {});
  it('upsertLedger is unique by (source, source_ref); a later status change updates the row; invalid rows are skipped', () => {
    expect(cs.upsertLedger([lrow(), lrow({ source: 'thread', source_ref: 'note:U1:1:abcd1234', status: 'sent' })], { now: T })).toBe(2);
    expect(cs.upsertLedger([lrow()], { now: T + 1 })).toBe(0);
    expect(cs.upsertLedger([lrow({ status: 'sent' })], { now: T + 2 })).toBe(1);
    expect(cs.upsertLedger([lrow({ source_ref: null }), lrow({ channel: 'email', source_ref: 'w9' }), lrow({ status: 'odd', source_ref: 'w8' })], { now: T })).toBe(0);
    const rows = cs.ledgerFor('U1', EP);
    expect(rows.map((r) => [r.source, r.status])).toEqual([['write_gate', 'sent'], ['thread', 'sent']]);
    expect(cs.ledgerFor('U1', 'other')).toEqual([]);
  });

  it('item 5: ledgerFor / commitmentsFor take a key list: exact keys and <wrId>:* for every legacy key of that WR', () => {
    const J = 'J:U1:202611200000';
    cs.upsertLedger([lrow({ source_ref: 'a', episode_key: J, at: T + 3 }), lrow({ source_ref: 'b', episode_key: 'wr-1:900100', at: T + 1 }),
      lrow({ source_ref: 'c', episode_key: 'wr-1:none', at: T + 2 }), lrow({ source_ref: 'd', episode_key: 'wr-10:none', at: T + 4 }),
      lrow({ source_ref: 'e', episode_key: 'wr_1:none', at: T + 5 })], { now: T });
    expect(cs.ledgerFor('U1', [J, 'wr-1:*']).map((r) => r.source_ref)).toEqual(['b', 'c', 'a']);
    expect(cs.ledgerFor('U1', [J]).map((r) => r.source_ref)).toEqual(['a']);
    expect(cs.ledgerFor('U1', J).map((r) => r.source_ref)).toEqual(['a']);
    expect(cs.ledgerFor('U1', []).map((r) => r.source_ref)).toEqual([]);
    const c = (k, key) => ({ msgKey: k, unitId: 'U1', episodeKey: key, side: 'dealer', source: 'decisiv', at: T, dueAt: T + DAY, via: 'parser', text: 'by fri' });
    cs.upsertCommitment([c('m1', J), c('m2', 'wr-1:900100'), c('m3', 'wr-9:none')], { now: T });
    expect(cs.commitmentsFor('U1', [J, 'wr-1:*']).map((r) => r.msg_key).sort()).toEqual(['m1', 'm2']);
    expect(cs.commitmentsFor('U1', 'wr-9:none').map((r) => r.msg_key)).toEqual(['m3']);
    expect(L.episodeKeyMatches([J, 'wr-1:*'], 'wr-1:900100')).toBe(true);
    expect(L.episodeKeyMatches([J, 'wr-1:*'], 'wr-10:none')).toBe(false);
  });

  it('upsertCommitment inserts once per msg_key, fills a missing due date, never overwrites one; AI watermark', () => {
    const c = { msgKey: 'U1|dealer|1|aa', unitId: 'U1', episodeKey: EP, side: 'dealer', source: 'decisiv', at: T, dueAt: null, via: 'pending_ai', text: 'will advise' };
    expect(cs.upsertCommitment([c], { now: T })).toBe(1);
    expect(cs.upsertCommitment(c, { now: T })).toBe(0);
    expect(cs.commitmentsNeedingAi({ limit: 5 }).map((r) => r.msg_key)).toEqual(['U1|dealer|1|aa']);
    expect(cs.markCommitmentAiTried('U1|dealer|1|aa')).toBe(true);
    expect(cs.commitmentsNeedingAi({ limit: 5 })).toEqual([]);
    expect(cs.markCommitmentAiTried('U1|dealer|1|aa', { dueAt: T + DAY, kind: 'update', text: 'by thu', confidence: 0.8 })).toBe(true);
    expect(cs.commitmentsFor('U1', EP)[0]).toMatchObject({ due_at: T + DAY, via: 'ai', ai_tried: 1, confidence: 0.8 });
    expect(cs.upsertCommitment(Object.assign({}, c, { dueAt: T + 2 * DAY, via: 'parser' }), { now: T })).toBe(0);
    expect(cs.commitmentsFor('U1', EP)[0].due_at).toBe(T + DAY);
  });
});

describe('judge, DM and meta counters', () => {
  it('applyJudgment: send stays pending; wait -> watching with a clamped revisit (3 per row); skip -> skipped; invalid -> INVALID_INPUT', () => {
    const a = up(spec());
    expect(cs.applyJudgment(a.followupId, { decision: 'maybe' })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(cs.applyJudgment(a.followupId, { decision: 'wait', revisitDate: '12/01/2026' })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(cs.applyJudgment(a.followupId, { decision: 'send', reason: 'x'.repeat(201) })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(cs.applyJudgment(a.followupId, { decision: 'wait', revisitDate: '2030-01-01', reason: 'dealer committed' }, { now: T })).toEqual({ ok: true, status: 'watching' });
    expect(row(a.followupId)).toMatchObject({ status: 'watching', revisit_at: T + 7 * DAY, judge_waits: 1, judge_reason: 'dealer committed' });
    expect(cs.applyJudgment(a.followupId, { decision: 'send' })).toEqual({ ok: false, code: 'NOT_FOUND' });
    for (let i = 2; i <= 4; i++) {
      engine.prepare("UPDATE ap_followup SET status = 'pending' WHERE followup_id = ?").run(a.followupId);
      const r = cs.applyJudgment(a.followupId, { decision: 'wait', revisitDate: null }, { now: T });
      expect(r.status).toBe(i <= 3 ? 'watching' : 'pending');
    }
    expect(row(a.followupId).judge_waits).toBe(3);
    const b = up(spec({ asks: [{ key: 'ETR', text: 'ETR' }] }), { unitId: 'U2' });
    expect(cs.applyJudgment(b.followupId, { decision: 'wait', revisitDate: '2026-11-20' }, { now: T }).status).toBe('watching');
    expect(row(b.followupId).revisit_at).toBe(T + H);
    const c = up(spec(), { unitId: 'U3' });
    expect(cs.applyJudgment(c.followupId, { decision: 'skip', reason: 'answered' }, { now: T })).toEqual({ ok: true, status: 'skipped' });
    expect(row(c.followupId)).toMatchObject({ status: 'skipped', judged_at: T, closed_at: T });
    const d = up(spec(), { unitId: 'U4' });
    expect(cs.applyJudgment(d.followupId, { decision: 'send' }, { now: T })).toEqual({ ok: true, status: 'pending' });
    expect(row(d.followupId).judged_at).toBe(T);
  });

  it('listJudgeable / claimJudgeable: pending unjudged updateRequest rows; 10-minute spacing in fu_judge_last_at; 2 failures -> unavailable', () => {
    const a = up(spec());
    up(spec({ action: 'offsiteUpdate', template: 'OFFSITE_UPDATE', asks: [] }));
    expect(cs.listJudgeable({ limit: 10 }).map((r) => r.followup_id)).toEqual([a.followupId]);
    expect(cs.claimJudgeable({ limit: 10, now: T, spacingMs: 600000 }).length).toBe(1);
    expect(cs.claimJudgeable({ limit: 10, now: T + 599999, spacingMs: 600000 })).toEqual([]);
    expect(cs.metaGet('fu_judge_last_at')).toBe(String(T));
    expect(cs.recordJudgeFailure(a.followupId)).toMatchObject({ ok: true, failures: 1, judgeStatus: null });
    expect(cs.recordJudgeFailure(a.followupId)).toMatchObject({ ok: true, failures: 2, judgeStatus: 'unavailable' });
    expect(cs.listJudgeable({ limit: 10 })).toEqual([]);
  });

  it('recordDmAttempt closes at 5 as closed / dm_failed; markDelivered -> sent_dm; listDmDue', () => {
    const q = up(spec({ action: 'dealerQuestion', template: 'JUSTME_QUESTION', asks: [], noteAt: T - H, noteSha: 'abc', fingerprint: L.sha1('q1') }), { mode: 'auto' });
    expect(cs.listDmDue({ limit: 5 }).map((r) => r.note_sha)).toEqual(['abc']);
    for (let i = 1; i <= 4; i++) expect(cs.recordDmAttempt(q.followupId, { now: T })).toMatchObject({ attempts: i, closed: false });
    expect(cs.recordDmAttempt(q.followupId, { now: T })).toMatchObject({ attempts: 5, closed: true });
    expect(row(q.followupId)).toMatchObject({ status: 'closed', close_reason: 'dm_failed' });
    const q2 = up(spec({ action: 'dealerQuestion', template: 'JUSTME_QUESTION', asks: [], noteAt: T, noteSha: 'def', fingerprint: L.sha1('q2') }), { mode: 'auto' });
    expect(cs.markDelivered(q2.followupId, { at: T + 5, channel: 'justme' })).toBe(true);
    expect(cs.markDelivered(q2.followupId, { at: T + 6 })).toBe(false);
    expect(row(q2.followupId)).toMatchObject({ status: 'sent_dm', closed_at: T + 5 });
  });

  it('reserveDmSlot / reserveFuCounter count to the cap; metaGet / metaSet accept fu_* keys only; metaSet(null) deletes', () => {
    expect(cs.reserveDmSlot('fu_dm_hour:2026-11-20T10', 2)).toBe(true);
    expect(cs.reserveDmSlot('fu_dm_hour:2026-11-20T10', 2)).toBe(true);
    expect(cs.reserveDmSlot('fu_dm_hour:2026-11-20T10', 2)).toBe(false);
    expect(() => cs.reserveDmSlot('fu_ai_calls:2026-11-20', 2)).toThrow(/INVALID_INPUT/);
    expect(cs.reserveFuCounter('fu_ai_calls:2026-11-20', 0)).toBe(false);
    expect(() => cs.metaSet('ai_calls:2026-11-20', 1)).toThrow(/INVALID_INPUT/);
    expect(() => cs.metaGet('schema_version')).toThrow(/INVALID_INPUT/);
    expect(cs.metaSet('fu_justme_channel', '{"id":null}')).toBe(true);
    expect(cs.metaGet('fu_justme_channel')).toBe('{"id":null}');
    expect(cs.metaSet('fu_justme_channel', null)).toBe(true);
    expect(cs.metaGet('fu_justme_channel')).toBe(null);
  });
});

describe('prune additions', () => {
  it('deletes non-open follow-up rows, ledger and commitment rows older than pruneDays and fu_* counters older than 2 days', () => {
    const NOW = T + 40 * DAY;
    const old = up(spec(), { unitId: 'U1', now: T });
    cs.closeFollowUp(old.followupId, 'expired', 'x', { now: T });
    const openOld = up(spec(), { unitId: 'U2', now: T });
    const recent = up(spec(), { unitId: 'U3', now: NOW - DAY });
    cs.closeFollowUp(recent.followupId, 'expired', 'x', { now: NOW - DAY });
    cs.upsertLedger([{ unit_id: 'U1', episode_key: EP, channel: 'decisiv', what: 'asks', fp: 'f', status: 'sent', source: 'thread', source_ref: 'a', at: T }], { now: T });
    cs.upsertLedger([{ unit_id: 'U1', episode_key: EP, channel: 'decisiv', what: 'asks', fp: 'f', status: 'sent', source: 'thread', source_ref: 'b', at: NOW - DAY }], { now: T });
    cs.upsertCommitment([{ msgKey: 'k1', unitId: 'U1', episodeKey: EP, side: 'dealer', source: 'decisiv', at: T, via: 'parser' }], { now: T });
    cs.metaSet('fu_ai_calls:2026-12-27', 5);
    cs.metaSet('fu_ai_calls:2026-12-29', 5);
    cs.metaSet('fu_dm_hour:2026-12-27T10', 1);
    cs.metaSet('fu_dm_hour:2026-12-29T10', 1);
    const r = cs.prune({ now: NOW, force: true, followUpPruneDays: 30 });
    expect(r.followUps).toMatchObject({ rows: 1, ledger: 1, commitments: 1, meta: 2 });
    expect(row(old.followupId)).toBe(null);
    expect(row(openOld.followupId).status).toBe('pending');
    expect(row(recent.followupId).status).toBe('expired');
    expect(cs.metaGet('fu_ai_calls:2026-12-29')).toBe('5');
    expect(cs.metaGet('fu_dm_hour:2026-12-27T10')).toBe(null);
  });
});

describe('prune: HVE first-seen clocks', () => {
  it('deletes fu_hve:* keys whose stored time is older than pruneDays and keeps recent ones', () => {
    const NOW = T + 40 * DAY;
    cs.metaSet('fu_hve:aaaaaaaaaaaaaaaaaaaaaaaa', T + '|840000');
    cs.metaSet('fu_hve:bbbbbbbbbbbbbbbbbbbbbbbb', (NOW - DAY) + '|na');
    const r = cs.prune({ now: NOW, force: true, followUpPruneDays: 30 });
    expect(r.followUps.meta).toBeGreaterThanOrEqual(1);
    expect(cs.metaGet('fu_hve:aaaaaaaaaaaaaaaaaaaaaaaa')).toBe(null);
    expect(cs.metaGet('fu_hve:bbbbbbbbbbbbbbbbbbbbbbbb')).toBe((NOW - DAY) + '|na');
  });
});
describe('Part C board reads: recentFollowUps and sentFollowUpCount', () => {
  it('closed rows newest first since a time (open rows excluded); sent_seen + sent_dm counted from local midnight', () => {
    const midnight = new Date(T);
    midnight.setHours(0, 0, 0, 0);
    const M = midnight.getTime();
    const mk = (unit, fp, action) => up(spec({ fingerprint: fp, action: action || 'updateRequest' }), { unitId: unit }).followupId;
    const before = mk('U1', 'fp_before');
    const seen = mk('U2', 'fp_seen');
    const dm = mk('U3', 'fp_dm', 'dealerQuestion');
    const dis = mk('U4', 'fp_dis');
    const open = mk('U5', 'fp_open');
    cs.closeFollowUps([{ id: before, status: 'sent_seen', reason: 'our_note' }], { now: M - 60000 });
    cs.closeFollowUps([{ id: seen, status: 'sent_seen', reason: 'our_note' }], { now: M + H });
    expect(cs.markDelivered(dm, { at: M + 2 * H, channel: 'justme' })).toBe(true);
    cs.closeFollowUps([{ id: dis, status: 'dismissed', reason: 'user' }], { now: M + 3 * H });
    expect(cs.sentFollowUpCount(M)).toBe(2);
    expect(cs.sentFollowUpCount(M - 2 * H)).toBe(3);
    const recent = cs.recentFollowUps({ sinceMs: M - 2 * H, limit: 300 });
    expect(recent.map((r) => r.followup_id)).toEqual([dis, dm, seen, before]);
    expect(recent.map((r) => r.followup_id)).not.toContain(open);
    expect(recent[0]).toMatchObject({ status: 'dismissed', close_reason: 'user', why: ['template rule x'] });
    expect(cs.recentFollowUps({ sinceMs: M, limit: 2 }).map((r) => r.followup_id)).toEqual([dis, dm]);
  });
});
