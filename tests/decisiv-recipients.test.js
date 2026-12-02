// tests/decisiv-recipients.test.js — the Decisiv reply recipient ladder
// (src/writes/decisiv-recipients.js): role classification, engagement from the
// activity_logs notes, and the pre-tick suggestion. Synthetic contacts only
// (role strings mirror a real case roster shape; names and ids are invented).
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const R = require('../src/writes/decisiv-recipients');

const cid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const C = (n, jobRole, extra = {}) => Object.assign({ id: cid(n), name: 'Person ' + n, jobRole, subGroup: 'Dealer Group A', filterName: 'subcase_dealer' }, extra);

// Mirrors the shape of a real case roster: two SAs, three service managers, two
// service directors, fleet support + fleet manager, plus techs / parts / billing /
// warranty / leasing / other / blank-role entries.
const SA1 = C(1, 'Service Advisor');
const SA2 = C(2, 'Service Advisor');
const SM = [C(3, 'Service Manager'), C(4, 'Service Manager'), C(5, 'Service Manager')];
const SD = [C(6, 'Service Director'), C(7, 'Service Director')];
const FS = [C(8, 'Fleet Support'), C(9, 'Fleet Manager')];
const NEVERS = [
  C(10, 'Billing Accounting'), C(11, 'Technician'), C(12, 'Technician'), C(13, 'Parts Counter'), C(14, 'Parts Manager'),
  C(15, 'Warranty'), C(16, 'Warranty Administrator'), C(17, 'Warranty Manager'), C(18, 'Leasing'),
];
const OTHERS = [C(19, 'Operations Manager'), C(20, 'Field Service Manager'), C(21, 'Shop Foreman')];
const BLANKS = [C(22, ''), C(23, ''), C(24, '')];
const AMAZON_SA = C(25, 'Service Advisor', { subGroup: 'Amazon Logistics', filterName: 'fleet_dealer' });
const FULL = [SA1, SA2, ...SM, ...SD, ...FS, ...NEVERS, ...OTHERS, ...BLANKS, AMAZON_SA];
const without = (list, drop) => list.filter((c) => !drop.includes(c));

const person = (c, extra = {}) => Object.assign({ groupId: -1, id: c.id, name: c.name, job_role: '' }, extra);
const note = (id, created_at, from, recipients = [], extra = {}) => Object.assign({ id, created_at, from, recipients }, extra);

describe('classifyRole', () => {
  const cases = {
    service_advisor: ['Service Advisor', 'service_advisor', 'SERVICE ADVISOR', 'Service Adviser', 'Service Writer', 'Service Consultant', 'SA', 'advisor'],
    service_manager: ['Service Manager', 'service-manager', 'SERVICE_MANAGER', 'Service Mgr'],
    service_director: ['Service Director', 'service_director', 'Director of Service'],
    fleet: ['Fleet Support', 'Fleet Manager', 'fleet_manager', 'Fleet Services', 'Fleet Coordinator'],
    never: ['Billing Accounting', 'Technician', 'tech', 'Parts Counter', 'Parts Manager', 'Warranty', 'Warranty Administrator',
      'Warranty Manager', 'Leasing', 'Accounts Receivable', 'Mechanic'],
    other: ['Operations Manager', 'Field Service Manager', 'Field Service Advisor', 'Shop Foreman', 'Sales'],
    blank: ['', '-', '\u2014', null, undefined, '   '],
  };
  for (const [cls, roles] of Object.entries(cases)) {
    it(cls, () => { for (const r of roles) expect(R.classifyRole(r), String(r)).toBe(cls); });
  }
});

describe('isAmazonSide', () => {
  it('sub_group Amazon or filter fleet_dealer', () => {
    expect(R.isAmazonSide(AMAZON_SA)).toBe(true);
    expect(R.isAmazonSide(C(1, 'x', { subGroup: 'AMAZON LOGISTICS', filterName: 'dealer' }))).toBe(true);
    expect(R.isAmazonSide(C(1, 'x', { subGroup: 'Other', filterName: 'fleet_dealer' }))).toBe(true);
    expect(R.isAmazonSide(SA1)).toBe(false);
  });
});

describe('engagementFromNotes', () => {
  it('keeps dealer-side people only, ignores drafts and system notes, ranks newest first, author wins ties', () => {
    const json = { notes: [
      note(1, '11/12/26 9:00 am EST', person(SA2), [person(SA1), { groupId: -2, id: cid(90), name: 'Amazon User' }]),
      note(2, '11/13/26 9:00 am EST', { groupId: -3, id: cid(91), name: 'OEM User' }, [person(SM[0])]),
      note(3, '11/14/26 9:00 am EST', person(SD[0]), [], { draft: true }),
      note(4, '11/14/26 10:00 am EST', person(SD[1]), [], { system_generated: true }),
    ] };
    const e = R.engagementFromNotes(json);
    expect(e.map((x) => x.id)).toEqual([SM[0].id, SA2.id, SA1.id]);
    expect(e.map((x) => x.rank)).toEqual([0, 1, 1]);
    expect(e.some((x) => x.id === cid(90) || x.id === cid(91))).toBe(false);
  });

  it('feed order when created_at does not parse; caps at maxNotes', () => {
    const json = { notes: [note(1, 'bad', person(SA1)), note(2, 'bad', person(SA2))] };
    expect(R.engagementFromNotes(json).map((x) => x.id)).toEqual([SA1.id, SA2.id]);
    expect(R.engagementFromNotes(json, { maxNotes: 1 }).map((x) => x.id)).toEqual([SA1.id]);
    expect(R.engagementFromNotes(null)).toEqual([]);
  });
});

// FEAT-5 item 8b (option b): scope a directory-sized roster to the dealer-side people on the feed.
describe('engagedDealerIds / scopeRosterByEngagement', () => {
  it('every non-draft note counts, system-generated included; only groupId -1 with a UUID id', () => {
    const json = { notes: [
      note(1, '11/30/26 6:01 pm EST', { groupId: -3, id: cid(91), name: 'Uptime User' }, [person(SA1), { groupId: -2, id: cid(90), name: 'Amazon User' }]),
      note(2, '11/16/26 2:35 pm EST', person(SM[0]), [{ groupId: -2, id: cid(92) }], { system_generated: true }),
      note(3, '11/14/26 9:00 am EST', person(SD[0]), [], { draft: true }),
      note(4, '11/13/26 9:00 am EST', person(SA2, { id: SA2.id.toUpperCase() }), [{ groupId: -1, id: 'not-a-uuid', name: 'Fake' }, { groupId: '-1', id: cid(40) }]),
    ] };
    expect([...R.engagedDealerIds(json)].sort()).toEqual([SA1.id, SA2.id, SM[0].id, cid(40)].sort());
    expect(R.engagedDealerIds(null).size).toBe(0);
    expect(R.engagedDealerIds({ notes: [note(1, 'x', { groupId: -3, id: cid(91) })] }).size).toBe(0);
  });

  it('keeps engaged roster entries in roster order and drops Amazon-side ones', () => {
    const ids = new Set([SA2.id, SM[1].id, AMAZON_SA.id, cid(99)]);
    expect(R.scopeRosterByEngagement(FULL, ids).map((c) => c.id)).toEqual([SA2.id, SM[1].id]);
    expect(R.scopeRosterByEngagement(FULL, [SA1.id])).toEqual([SA1]);
    expect(R.scopeRosterByEngagement(FULL, new Set())).toEqual([]);
    expect(R.scopeRosterByEngagement(null, ids)).toEqual([]);
  });
});

describe('suggestRecipients ladder', () => {
  it('two SAs, nobody engaged -> both SAs', () => {
    const s = R.suggestRecipients(FULL, []);
    expect(s).toEqual({ ids: [SA1.id, SA2.id], tier: 'service_advisor', basis: 'tier', label: 'Service Advisor' });
  });

  it('an SA engaged as author -> only that SA', () => {
    const e = R.engagementFromNotes({ notes: [note(1, 'x', person(SA2))] });
    expect(R.suggestRecipients(FULL, e)).toMatchObject({ ids: [SA2.id], basis: 'engaged', tier: 'service_advisor' });
  });

  it('an SA engaged only as recipient -> that SA', () => {
    const e = R.engagementFromNotes({ notes: [note(1, 'x', person(SM[0]), [person(SA1)])] });
    expect(R.suggestRecipients(FULL, e).ids).toEqual([SA1.id]);
  });

  it('two engaged SAs -> the most recent', () => {
    const e = R.engagementFromNotes({ notes: [
      note(1, '11/10/26 9:00 am EST', person(SA1)),
      note(2, '11/12/26 9:00 am EST', person(SA2)),
    ] });
    expect(R.suggestRecipients(FULL, e).ids).toEqual([SA2.id]);
  });

  it('no SA -> all Service Managers; no SM -> Service Directors; no SD -> Fleet Support / Manager', () => {
    let list = without(FULL, [SA1, SA2]);
    expect(R.suggestRecipients(list, [])).toMatchObject({ ids: SM.map((c) => c.id), tier: 'service_manager', label: 'Service Manager' });
    list = without(list, SM);
    expect(R.suggestRecipients(list, [])).toMatchObject({ ids: SD.map((c) => c.id), tier: 'service_director', label: 'Service Director' });
    list = without(list, SD);
    expect(R.suggestRecipients(list, [])).toMatchObject({ ids: FS.map((c) => c.id), tier: 'fleet', label: 'Fleet Support / Fleet Manager' });
  });

  it('no tier -> the last-engaged blank-role dealer contact; nobody engaged -> nothing', () => {
    const list = [...NEVERS, ...OTHERS, ...BLANKS, AMAZON_SA];
    const e = R.engagementFromNotes({ notes: [note(1, 'x', person(BLANKS[1])), note(2, 'x', person(BLANKS[0]))] });
    expect(R.suggestRecipients(list, e)).toEqual({ ids: [BLANKS[1].id], tier: 'unclassified', basis: 'last-engaged', label: 'Last engaged dealer contact' });
    expect(R.suggestRecipients(list, [])).toEqual({ ids: [], tier: null, basis: 'none', label: '' });
    expect(R.suggestRecipients([], [])).toEqual({ ids: [], tier: null, basis: 'none', label: '' });
  });

  it('engaged Technician / Parts / Billing / Warranty / Leasing / other roles and an Amazon-side SA are never picked', () => {
    const list = [...NEVERS, ...OTHERS, AMAZON_SA];
    const e = R.engagementFromNotes({ notes: list.map((c, i) => note(i + 1, 'x', person(c))) });
    expect(R.suggestRecipients(list, e).ids).toEqual([]);
    // Amazon SA engaged with dealer SAs present -> the dealer SAs, never the Amazon one.
    const s = R.suggestRecipients(FULL, R.engagementFromNotes({ notes: [note(1, 'x', person(AMAZON_SA))] }));
    expect(s.ids).toEqual([SA1.id, SA2.id]);
    expect(s.ids).not.toContain(AMAZON_SA.id);
  });

  it('a blank roster role is upgraded by the note job_role', () => {
    const list = [...SM, BLANKS[0]];
    const e = R.engagementFromNotes({ notes: [note(1, 'x', person(BLANKS[0], { job_role: 'service_advisor' }))] });
    expect(R.suggestRecipients(list, e)).toMatchObject({ ids: [BLANKS[0].id], tier: 'service_advisor', basis: 'engaged' });
  });

  it('name fallback when note ids differ, only for a unique roster name', () => {
    const a = C(30, 'Service Advisor', { name: 'Advisor One' });
    const b = C(31, 'Service Advisor', { name: 'Advisor Two' });
    const e = [{ id: 'other-id', name: 'advisor  two', jobRole: '', rank: 0 }];
    expect(R.suggestRecipients([a, b], e).ids).toEqual([b.id]);
    const dupe = C(32, 'Technician', { name: 'Advisor Two' });
    expect(R.suggestRecipients([a, b, dupe], e).ids).toEqual([a.id, b.id]);
  });
});

describe('suggestRecipients opts.escalate (off-site follow-up §B14)', () => {
  const esc = { escalate: true };
  it('SA tier -> Service Managers; an engaged SA stays ticked with them', () => {
    expect(R.suggestRecipients(FULL, [], esc)).toEqual({ ids: SM.map((c) => c.id), tier: 'service_manager', basis: 'escalated', label: 'Service Manager (escalated)' });
    const e = R.engagementFromNotes({ notes: [note(1, 'x', person(SA2))] });
    expect(R.suggestRecipients(FULL, e, esc)).toEqual({ ids: [SA2.id, ...SM.map((c) => c.id)], tier: 'service_manager', basis: 'escalated', label: 'Service Manager (escalated)' });
  });
  it('SM -> Service Directors; SD -> Fleet; an empty tier above is skipped', () => {
    expect(R.suggestRecipients(without(FULL, [SA1, SA2]), [], esc)).toMatchObject({ ids: SD.map((c) => c.id), tier: 'service_director', basis: 'escalated' });
    expect(R.suggestRecipients(without(FULL, [SA1, SA2, ...SM]), [], esc)).toMatchObject({ ids: FS.map((c) => c.id), tier: 'fleet', label: 'Fleet Support / Fleet Manager (escalated)' });
    expect(R.suggestRecipients(without(FULL, [...SM, ...SD]), [], esc)).toMatchObject({ ids: FS.map((c) => c.id), tier: 'fleet', basis: 'escalated' });
  });
  it('Fleet at the top, no higher tier, unclassified and none are unchanged', () => {
    const top = without(FULL, [SA1, SA2, ...SM, ...SD]);
    expect(R.suggestRecipients(top, [], esc)).toEqual(R.suggestRecipients(top, []));
    const saOnly = [SA1, ...NEVERS];
    expect(R.suggestRecipients(saOnly, [], esc)).toEqual({ ids: [SA1.id], tier: 'service_advisor', basis: 'tier', label: 'Service Advisor' });
    const list = [...NEVERS, ...OTHERS, ...BLANKS, AMAZON_SA];
    const e = R.engagementFromNotes({ notes: [note(1, 'x', person(BLANKS[1]))] });
    expect(R.suggestRecipients(list, e, esc)).toEqual(R.suggestRecipients(list, e));
    expect(R.suggestRecipients([], [], esc)).toEqual({ ids: [], tier: null, basis: 'none', label: '' });
  });
  it('default and non-true escalate values return the base result', () => {
    const e = R.engagementFromNotes({ notes: [note(1, 'x', person(SA2))] });
    for (const o of [undefined, {}, { escalate: false }, { escalate: 'yes' }, { escalate: 1 }]) {
      expect(R.suggestRecipients(FULL, e, o)).toEqual(R.suggestRecipients(FULL, e));
    }
  });
});
