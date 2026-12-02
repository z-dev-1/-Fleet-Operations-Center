// tests/decisiv-reply.test.js — src/writes/decisiv-reply.js: the exact nested
// reply body, N contacts -> N recipients, the case-roster path (estimate id,
// filter=subcase_dealer then dealer, group_id=-1), the full-directory guard,
// latest-note selection, and the approval-token check. Plus static guards: the reply path
// and the case POST helper live only where they should, and no automated
// path (autopilot, scheduler, dbr, health, asana, ai) can stage a Decisiv reply.
// Synthetic ids and names only; every network call is a mock.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);

const dr = require('../src/writes/decisiv-reply');

const EST = '1000001';
const CASE = '1000002';
const SR = 'https://paccarpg.decisiv.net/fleet/estimates/' + EST;
const cid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const contact = (n, o = {}) => Object.assign({ id: cid(n), name: 'Contact ' + n, email: 'c' + n + '@example.test', job_role: 'Role ' + n,
  sub_group: n % 2 ? 'Dealer Group A' : 'Amazon Staff Group', pinned: true, filter_name: n % 2 ? 'dealer' : 'fleet_dealer' }, o);
const many = (n, from = 1) => Array.from({ length: n }, (_, i) => contact(from + i));
// apiGetForCase mock answering per filter: { subcase_dealer: [...] | Error, dealer: [...] | Error }.
// The feed's latest note carries no estimate_id unless a test passes one, so
// the case id falls back to the parent (EST).
const rosterApi = (byFilter, notes = [{ id: 5000001, created_at: '11/10/26 10:28 am EST' }]) => ({
  getActivityLogs: vi.fn(async () => ({ notes })),
  getEstimateContacts: vi.fn(async () => { throw new Error('groups endpoint must not be called'); }),
  apiGetForCase: vi.fn(async (_u, p) => {
    const f = /[?&]filter=([a-z_]+)&/.exec(p)[1];
    const v = byFilter[f];
    if (v instanceof Error) throw v;
    return v === undefined ? [] : v;
  }),
});
const filterOf = (call) => /[?&]filter=([a-z_]+)&/.exec(call[1])[1];

afterEach(() => { dr._setDepsForTest({}); });

describe('buildReplyRequest', () => {
  it('builds the exact nested body; the case id is the URL estimate segment and subject_id; reply_to_id equals the note id', () => {
    const payload = { unitId: 'U1', caseId: CASE, estimateId: EST, srUrl: SR, text: 'Thank you',
      recipients: [{ id: cid(1), name: 'Dealer Writer A' }, { id: cid(2), name: 'Amazon Staff B' }, { id: cid(3), name: 'Dealer Writer C' }] };
    const { path: p, body } = dr.buildReplyRequest(payload, '5000001');
    expect(p).toBe('/mobilecomm/api/estimates/' + CASE + '/notes/5000001/reply.json');
    expect(body).toEqual({
      note: {
        recipients: [
          { to_recipient_uuid: cid(1), to_user_id: cid(1), to_group_id: -1 },
          { to_recipient_uuid: cid(2), to_user_id: cid(2), to_group_id: -1 },
          { to_recipient_uuid: cid(3), to_user_id: cid(3), to_group_id: -1 },
        ],
        draft: false,
        public: true,
        note: 'Thank you',
      },
      reply_to_id: '5000001',
      subject_id: 1000002,
      group_id: -1,
    });
    expect(typeof body.subject_id).toBe('number');
    expect(typeof body.reply_to_id).toBe('string');
    expect(p).toContain('/notes/' + body.reply_to_id + '/');
  });

  it('N selected contacts -> N recipient entries (1, 3, 50)', () => {
    for (const n of [1, 3, 50]) {
      const recipients = Array.from({ length: n }, (_, i) => ({ id: cid(i + 1), name: 'N' + i }));
      const { body } = dr.buildReplyRequest({ caseId: CASE, estimateId: EST, text: 'x', recipients }, 5000001);
      expect(body.note.recipients).toHaveLength(n);
      expect(body.note.recipients.map((r) => r.to_recipient_uuid)).toEqual(recipients.map((r) => r.id));
    }
  });

  it('throws on no recipients, too many, empty text, a non-numeric case id or a bad recipient id', () => {
    const ok = { caseId: CASE, estimateId: EST, text: 'x', recipients: [{ id: cid(1) }] };
    expect(() => dr.buildReplyRequest(Object.assign({}, ok, { recipients: [] }), 5000001)).toThrow();
    expect(() => dr.buildReplyRequest(Object.assign({}, ok, { recipients: Array.from({ length: 51 }, (_, i) => ({ id: cid(i + 1) })) }), 5000001)).toThrow();
    expect(() => dr.buildReplyRequest(Object.assign({}, ok, { text: '   ' }), 5000001)).toThrow();
    expect(() => dr.buildReplyRequest(Object.assign({}, ok, { caseId: 'abc' }), 5000001)).toThrow();
    expect(() => dr.buildReplyRequest(Object.assign({}, ok, { recipients: [{ id: 'not-a-uuid' }] }), 5000001)).toThrow();
    expect(() => dr.buildReplyRequest(ok, '')).toThrow();
  });
});

describe('paths and refs', () => {
  it('the roster path takes the id and one of the two filters, with group_id=-1 and mobile=false', () => {
    expect(dr.rosterPath(EST, 'subcase_dealer')).toBe('/mobilecomm/api/contacts/estimate_contacts_for_group.json?estimate_id=1000001&group_id=-1&filter=subcase_dealer&mobile=false');
    expect(dr.rosterPath(EST, 'dealer')).toBe('/mobilecomm/api/contacts/estimate_contacts_for_group.json?estimate_id=1000001&group_id=-1&filter=dealer&mobile=false');
    expect(() => dr.rosterPath(EST, 'fleet_dealer')).toThrow();
    expect(() => dr.rosterPath(EST)).toThrow();
    expect([...dr.ROSTER_FILTERS]).toEqual(['subcase_dealer', 'dealer']);
  });
  it('the feed path is activity_logs page 1, 50 per page (not notes.json)', () => {
    expect(dr.activityPath(EST)).toBe('/mobilecomm/api/estimates/1000001/activity_logs?page=1&per_page=50');
  });
  it('replyRefFromUrl: PACCAR estimate URLs only', () => {
    expect(dr.replyRefFromUrl(SR + '?tab=notes')).toEqual({ estimateId: EST, srUrl: SR });
    expect(dr.replyRefFromUrl('https://pssmfleet.decisiv.net/fleet/estimates/7')).toEqual({ estimateId: '7', srUrl: 'https://pssmfleet.decisiv.net/fleet/estimates/7' });
    expect(dr.replyRefFromUrl('https://volvopg.asist.decisiv.net/fleet/estimates/7')).toEqual({ estimateId: '7', srUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/7' });
    expect(dr.replyRefFromUrl('https://evil.example/fleet/estimates/7')).toBe(null);
    expect(dr.replyRefFromUrl('https://volvopg.asist.decisiv.net.evil.example/fleet/estimates/7')).toBe(null);
    expect(dr.replyRefFromUrl('http://volvopg.asist.decisiv.net/fleet/estimates/7')).toBe(null);
    expect(dr.replyRefFromUrl('https://dtna.my.site.com/Servicetracker/s/case/500x')).toBe(null);
    expect(dr.replyRefFromUrl('http://paccarpg.decisiv.net/fleet/estimates/7')).toBe(null);
    expect(dr.replyRefFromUrl('')).toBe(null);
  });
});

describe('normalizeRoster', () => {
  it('keeps id, name, jobRole, subGroup, filterName; drops emails, non-UUID ids and duplicates', () => {
    const out = dr.normalizeRoster([contact(1), contact(2, { job_role: '' }), contact(1), { id: 'bad', name: 'X' }, null]);
    expect(out).toEqual([
      { id: cid(1), name: 'Contact 1', jobRole: 'Role 1', subGroup: 'Dealer Group A', filterName: 'dealer' },
      { id: cid(2), name: 'Contact 2', jobRole: '', subGroup: 'Amazon Staff Group', filterName: 'fleet_dealer' },
    ]);
    expect(JSON.stringify(out)).not.toContain('@');
  });
});

describe('pickLatestNote (synthetic activity_logs)', () => {
  const feed = (notes) => ({ notes, total_count: notes.length, page: 1, per_page: 50 });
  it('Decisiv-format created_at out of feed order -> the max timestamp', () => {
    const r = dr.pickLatestNote(feed([
      { id: 5000001, created_at: '11/10/26 10:28 am EST', draft: false },
      { id: 5000003, created_at: '11/12/26 1:05 pm EST', draft: false },
      { id: 5000002, created_at: '11/12/26 9:59 am EST', draft: false },
    ]));
    expect(r).toEqual({ ok: true, noteId: '5000003', noteEstimateId: '', by: 'created_at' });
  });
  it('12 am / 12 pm and 4-digit years parse in order', () => {
    expect(dr.parseNoteTime('11/12/26 12:05 am EST').ms).toBeLessThan(dr.parseNoteTime('11/12/26 1:00 am EST').ms);
    expect(dr.parseNoteTime('11/12/2026 12:05 pm').ms).toBeGreaterThan(dr.parseNoteTime('11/12/26 11:59 am PST').ms);
    expect(dr.parseNoteTime('nonsense')).toBe(null);
  });
  it('ties go to the earlier feed position (feed is newest-first)', () => {
    const r = dr.pickLatestNote(feed([
      { id: 5000005, created_at: '11/12/26 1:05 pm EST' },
      { id: 5000004, created_at: '11/12/26 1:05 pm EST' },
    ]));
    expect(r.noteId).toBe('5000005');
  });
  it('one unparsable created_at -> feed order (notes[0])', () => {
    const r = dr.pickLatestNote(feed([
      { id: 5000001, created_at: '11/10/26 10:28 am EST' },
      { id: 5000003, created_at: 'yesterday' },
    ]));
    expect(r).toEqual({ ok: true, noteId: '5000001', noteEstimateId: '', by: 'feed-order' });
  });
  it('returns the picked note\'s own estimate_id as a digit-string', () => {
    const r = dr.pickLatestNote(feed([
      { id: 5000001, estimate_id: 100, created_at: '11/10/26 10:28 am EST' },
      { id: 5000003, estimate_id: 200, subject: 'Case #200', created_at: '11/12/26 1:05 pm EST' },
      { id: 5000004, estimate_id: 300, created_at: '11/13/26 1:05 pm EST', draft: true },
    ]));
    expect(r).toEqual({ ok: true, noteId: '5000003', noteEstimateId: '200', by: 'created_at' });
    expect(dr.pickLatestNote(feed([{ id: 5000001, estimate_id: 'x1' }])).noteEstimateId).toBe('');
  });
  it('draft notes and notes without a numeric id are skipped', () => {
    const r = dr.pickLatestNote(feed([
      { id: 5000009, created_at: '11/20/26 10:28 am EST', draft: true },
      { id: 'abc', created_at: '11/19/26 10:28 am EST' },
      { id: '5000002', created_at: '11/11/26 10:28 am EST' },
    ]));
    expect(r.noteId).toBe('5000002');
  });
  it('an empty feed -> DECISIV_NO_NOTE', () => {
    expect(dr.pickLatestNote(feed([]))).toEqual({ ok: false, code: 'DECISIV_NO_NOTE' });
    expect(dr.pickLatestNote(null)).toEqual({ ok: false, code: 'DECISIV_NO_NOTE' });
  });
});

describe('loadCaseRoster / latestNoteId (mocked transport)', () => {
  it('subcase_dealer case (like the captured Volvo case): the estimate id goes straight to the roster GET, no groups call', async () => {
    const api = rosterApi({ subcase_dealer: [contact(1), contact(2)], dealer: many(3, 10) });
    dr._setDepsForTest({ api });
    const r = await dr.loadCaseRoster({ estimateId: EST, srUrl: SR });
    expect(api.getEstimateContacts).not.toHaveBeenCalled();
    expect(api.apiGetForCase).toHaveBeenCalledTimes(1);
    const [u, p] = api.apiGetForCase.mock.calls[0];
    expect(u).toBe(SR);
    expect(p).toBe('/mobilecomm/api/contacts/estimate_contacts_for_group.json?estimate_id=' + EST + '&group_id=-1&filter=subcase_dealer&mobile=false');
    expect(r).toEqual({ ok: true, caseId: EST, filter: 'subcase_dealer', contacts: dr.normalizeRoster([contact(1), contact(2)]) });
  });
  it('withEngagement adds who engaged on the case from the same single feed read; without it the result is unchanged', async () => {
    const notes = [{ id: 5000002, created_at: '11/11/26 9:00 am EST',
      from: { groupId: -1, id: cid(1), name: 'Contact 1', job_role: 'service_advisor' },
      recipients: [{ groupId: -2, id: cid(2), name: 'Contact 2' }] }];
    const api = rosterApi({ subcase_dealer: [contact(1), contact(2)] }, notes);
    dr._setDepsForTest({ api });
    const r = await dr.loadCaseRoster({ estimateId: EST, srUrl: SR }, { withEngagement: true });
    expect(api.getActivityLogs).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(true);
    expect(r.engaged).toEqual([{ id: cid(1), name: 'Contact 1', jobRole: 'service_advisor', rank: 0 }]);
    const api2 = rosterApi({ subcase_dealer: [contact(1), contact(2)] }, notes);
    dr._setDepsForTest({ api: api2 });
    const plain = await dr.loadCaseRoster({ estimateId: EST, srUrl: SR });
    expect(plain).toEqual({ ok: true, caseId: EST, filter: 'subcase_dealer', contacts: dr.normalizeRoster([contact(1), contact(2)]) });
    expect('engaged' in (await dr.latestNoteId({ estimateId: EST, srUrl: SR }))).toBe(false);
  });
  it('dealer case (like the captured filter=dealer case): subcase_dealer empty -> falls back to filter=dealer', async () => {
    const api = rosterApi({ subcase_dealer: [], dealer: [contact(3), contact(4), contact(5)] });
    dr._setDepsForTest({ api });
    const r = await dr.loadCaseRoster({ estimateId: EST, srUrl: SR });
    expect(api.apiGetForCase.mock.calls.map(filterOf)).toEqual(['subcase_dealer', 'dealer']);
    expect(api.apiGetForCase.mock.calls[1][1]).toBe('/mobilecomm/api/contacts/estimate_contacts_for_group.json?estimate_id=' + EST + '&group_id=-1&filter=dealer&mobile=false');
    expect(r.ok).toBe(true);
    expect(r.caseId).toBe(EST);
    expect(r.filter).toBe('dealer');
    expect(r.contacts.map((c) => c.id)).toEqual([cid(3), cid(4), cid(5)]);
  });
  it('a subcase_dealer transport error falls back to dealer', async () => {
    const api = rosterApi({ subcase_dealer: Object.assign(new Error('x'), { code: 'DECISIV_API_ERROR' }), dealer: [contact(1)] });
    dr._setDepsForTest({ api });
    expect(await dr.loadCaseRoster({ estimateId: EST, srUrl: SR })).toMatchObject({ ok: true, caseId: EST, filter: 'dealer' });
  });
  it('a full-directory-sized list loses to the other filter\'s smaller case roster', async () => {
    const api = rosterApi({ subcase_dealer: many(212), dealer: many(30, 300) });
    dr._setDepsForTest({ api });
    const r = await dr.loadCaseRoster({ estimateId: EST, srUrl: SR });
    expect(r.ok).toBe(true);
    expect(r.filter).toBe('dealer');
    expect(r.contacts).toHaveLength(30);
    expect(r.contacts[0].id).toBe(cid(300));
  });
  it('a list at the threshold is a case roster; one above it is not', async () => {
    dr._setDepsForTest({ api: rosterApi({ subcase_dealer: many(dr.DIRECTORY_SIZE) }) });
    expect(await dr.loadCaseRoster({ estimateId: EST, srUrl: SR })).toMatchObject({ ok: true, filter: 'subcase_dealer' });
    dr._setDepsForTest({ api: rosterApi({ subcase_dealer: many(dr.DIRECTORY_SIZE + 1) }) });
    expect(await dr.loadCaseRoster({ estimateId: EST, srUrl: SR })).toEqual({ ok: false, code: 'DECISIV_ROSTER_TOO_BROAD' });
  });
  it('only directory-sized lists -> DECISIV_ROSTER_TOO_BROAD, never presented as the case roster', async () => {
    dr._setDepsForTest({ api: rosterApi({ subcase_dealer: many(212), dealer: many(212) }) });
    expect(await dr.loadCaseRoster({ estimateId: EST, srUrl: SR })).toEqual({ ok: false, code: 'DECISIV_ROSTER_TOO_BROAD' });
  });
  it('both filters empty -> DECISIV_NO_ROSTER (fails closed)', async () => {
    const api = rosterApi({ subcase_dealer: [], dealer: { contacts: [] } });
    dr._setDepsForTest({ api });
    expect(await dr.loadCaseRoster({ estimateId: EST, srUrl: SR })).toEqual({ ok: false, code: 'DECISIV_NO_ROSTER' });
    expect(api.apiGetForCase).toHaveBeenCalledTimes(2);
  });
  it('a transport error on both filters never throws and returns its code', async () => {
    const e = Object.assign(new Error('x'), { code: 'DECISIV_SESSION_INVALID' });
    dr._setDepsForTest({ api: rosterApi({ subcase_dealer: e, dealer: e }) });
    expect(await dr.loadCaseRoster({ estimateId: EST, srUrl: SR })).toEqual({ ok: false, code: 'DECISIV_SESSION_INVALID' });
  });
  it('the roster id is the id that becomes subject_id in the reply body', async () => {
    dr._setDepsForTest({ api: rosterApi({ dealer: [contact(1)] }) });
    const r = await dr.loadCaseRoster({ estimateId: EST, srUrl: SR });
    const { body } = dr.buildReplyRequest({ caseId: r.caseId, estimateId: EST, text: 'x', recipients: r.contacts }, '5000001');
    expect(body.subject_id).toBe(Number(EST));
  });
  describe('case id from the latest note (parent 100, note estimate_id 200)', () => {
    const PARENT = '100';
    const PSR = 'https://volvopg.asist.decisiv.net/fleet/estimates/' + PARENT;
    const NOTES = [
      { id: 7000001, estimate_id: 150, created_at: '11/10/26 10:28 am EST', draft: false },
      { id: 7000002, estimate_id: 200, subject: 'Case #200', created_at: '11/12/26 9:00 am EST', draft: false },
      { id: 7000003, estimate_id: 999, created_at: '11/13/26 9:00 am EST', draft: true },
    ];
    it('reads the feed with the parent id first, then the roster with the note\'s estimate_id (not the parent)', async () => {
      const order = [];
      const api = rosterApi({ subcase_dealer: [contact(1), contact(2)] }, NOTES);
      api.getActivityLogs.mockImplementation(async () => { order.push('feed'); return { notes: NOTES }; });
      const get = api.apiGetForCase.getMockImplementation();
      api.apiGetForCase.mockImplementation(async (u, p) => { order.push('roster'); return get(u, p); });
      const logs = [];
      dr._setDepsForTest({ api, log: (m) => logs.push(m) });
      const r = await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR });
      expect(order).toEqual(['feed', 'roster']);
      expect(api.getActivityLogs).toHaveBeenCalledWith(PARENT, { srUrl: PSR, page: 1, perPage: 50 });
      expect(api.apiGetForCase.mock.calls[0][1]).toBe('/mobilecomm/api/contacts/estimate_contacts_for_group.json?estimate_id=200&group_id=-1&filter=subcase_dealer&mobile=false');
      expect(api.apiGetForCase.mock.calls.some((c) => c[1].includes('estimate_id=' + PARENT + '&'))).toBe(false);
      expect(r).toMatchObject({ ok: true, caseId: '200', filter: 'subcase_dealer' });
      expect(logs.some((m) => m.includes('case id from note'))).toBe(true);
    });
    it('the reply URL is /estimates/200/notes/<noteId>/reply.json and subject_id === 200', async () => {
      dr._setDepsForTest({ api: rosterApi({ dealer: [contact(1)] }, NOTES) });
      const roster = await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR });
      const latest = await dr.latestNoteId({ estimateId: PARENT, srUrl: PSR });
      expect(latest).toMatchObject({ ok: true, noteId: '7000002', noteEstimateId: '200', caseId: '200', caseIdFrom: 'note' });
      const { path: p, body } = dr.buildReplyRequest({ caseId: roster.caseId, estimateId: PARENT, text: 'x', recipients: roster.contacts }, latest.noteId);
      expect(p).toBe('/mobilecomm/api/estimates/200/notes/7000002/reply.json');
      expect(body.subject_id).toBe(200);
      expect(body.reply_to_id).toBe('7000002');
    });
    it('a note with no estimate_id falls back to the parent id and logs it', async () => {
      const logs = [];
      const api = rosterApi({ subcase_dealer: [contact(1)] }, [{ id: 7000002, created_at: '11/12/26 9:00 am EST' }]);
      dr._setDepsForTest({ api, log: (m) => logs.push(m) });
      const r = await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR });
      expect(r).toMatchObject({ ok: true, caseId: PARENT });
      expect(api.apiGetForCase.mock.calls[0][1]).toContain('estimate_id=' + PARENT + '&');
      expect(logs.some((m) => m.includes('case id from parent') && m.includes('no estimate_id'))).toBe(true);
      expect(await dr.latestNoteId({ estimateId: PARENT, srUrl: PSR })).toMatchObject({ caseId: PARENT, caseIdFrom: 'parent' });
    });
    it('a note whose estimate_id equals the parent uses the parent id', async () => {
      dr._setDepsForTest({ api: rosterApi({ subcase_dealer: [contact(1)] }, [{ id: 7000002, estimate_id: 100 }]) });
      expect(await dr.latestNoteId({ estimateId: PARENT, srUrl: PSR })).toMatchObject({ caseId: PARENT, caseIdFrom: 'parent' });
    });
    it('the >120 directory guard still trips on the note\'s case id', async () => {
      dr._setDepsForTest({ api: rosterApi({ subcase_dealer: many(212), dealer: many(212) }, NOTES) });
      expect(await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR })).toEqual({ ok: false, code: 'DECISIV_ROSTER_TOO_BROAD' });
    });
    it('subcase_dealer empty -> dealer, both with the note\'s case id', async () => {
      const api = rosterApi({ subcase_dealer: [], dealer: [contact(3)] }, NOTES);
      dr._setDepsForTest({ api });
      expect(await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR })).toMatchObject({ ok: true, caseId: '200', filter: 'dealer' });
      expect(api.apiGetForCase.mock.calls.map(filterOf)).toEqual(['subcase_dealer', 'dealer']);
      expect(api.apiGetForCase.mock.calls.every((c) => c[1].includes('estimate_id=200&'))).toBe(true);
    });
    it('both filters empty -> DECISIV_NO_ROSTER', async () => {
      dr._setDepsForTest({ api: rosterApi({ subcase_dealer: [], dealer: [] }, NOTES) });
      expect(await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR })).toEqual({ ok: false, code: 'DECISIV_NO_ROSTER' });
    });
    it('no note (empty feed or only drafts) -> DECISIV_NO_NOTE and no roster call', async () => {
      for (const notes of [[], [{ id: 7000003, estimate_id: 200, draft: true }]]) {
        const api = rosterApi({ subcase_dealer: [contact(1)] }, notes);
        dr._setDepsForTest({ api });
        expect(await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR })).toEqual({ ok: false, code: 'DECISIV_NO_NOTE' });
        expect(api.apiGetForCase).not.toHaveBeenCalled();
      }
    });
    it('a feed transport error fails closed with its code and no roster call', async () => {
      const api = rosterApi({ subcase_dealer: [contact(1)] });
      api.getActivityLogs.mockImplementation(async () => { throw Object.assign(new Error('x'), { code: 'DECISIV_SESSION_INVALID' }); });
      dr._setDepsForTest({ api });
      expect(await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR })).toEqual({ ok: false, code: 'DECISIV_SESSION_INVALID' });
      expect(api.apiGetForCase).not.toHaveBeenCalled();
    });
  });
  it('latestNoteId reads activity_logs page 1 / 50 and picks the newest', async () => {
    const api = { getActivityLogs: vi.fn(async () => ({ notes: [{ id: 5000001, created_at: '11/10/26 10:28 am EST' }, { id: 5000002, created_at: '11/11/26 10:28 am EST' }] })) };
    dr._setDepsForTest({ api });
    expect(await dr.latestNoteId({ estimateId: EST, srUrl: SR })).toMatchObject({ ok: true, noteId: '5000002' });
    expect(api.getActivityLogs).toHaveBeenCalledWith(EST, { srUrl: SR, page: 1, perPage: 50 });
  });
});

// FEAT-5 item 8b, option (b). Probe-shaped (livecheck-roster.json, case 321838):
// every id / group_id / filter returns the dealer directory (212 on the parent,
// 172-173 on the case id), both filters alike with filter_name subcase_dealer;
// the latest notes are from Uptime (-3); the dealer (Bergey's, -1) wrote 10
// notes; 9 dealer-side people are engaged and 4 of them are in the directory.
describe('engagement scoping of a directory-sized roster (probe-shaped)', () => {
  const PARENT = '3000001';
  const CASE_ID = '3000002';
  const SUBCASE = '3000003';
  const PSR = 'https://volvopg.asist.decisiv.net/fleet/estimates/' + PARENT;
  const ENG = [901, 902, 903, 904, 905, 906, 907, 908, 909].map(cid);
  const IN_ROSTER = [901, 902, 903, 904].map(cid);
  const dirEntry = (n, id) => ({ id: id || cid(n), name: 'Directory ' + n, email: 'd' + n + '@example.test', job_role: n % 3 ? '' : 'service_advisor',
    sub_group: 'Dealer Directory', filter_name: 'subcase_dealer' });
  // size entries; the 4 engaged people sit at the given indexes (one past MAX_ROSTER 200 in the 212 list).
  const directory = (size, at) => Array.from({ length: size }, (_, i) => {
    const k = at.indexOf(i);
    return dirEntry(i + 1, k >= 0 ? IN_ROSTER[k] : null);
  });
  const DIR_212 = directory(212, [5, 50, 150, 205]);
  const DIR_172 = directory(172, [3, 40, 99, 171]);
  const dealer = (i) => ({ id: ENG[i], name: 'Dealer Person ' + (i + 1), groupId: -1, groupName: null, jobRole: i === 0 ? 'service_advisor' : null });
  const amazon = (n) => ({ id: cid(950 + n), name: 'Amazon Person ' + n, groupId: -2, groupName: null, jobRole: null });
  const uptime = (n) => ({ id: cid(970 + n), name: 'Uptime Person ' + n, groupId: -3, groupName: null, jobRole: 'customer_service_representative' });
  const n = (id, est, at, from, recipients, extra = {}) => Object.assign({ id, estimate_id: est, created_at: at, draft: false, system_generated: false, from, recipients }, extra);
  const FEED = { total_count: 15, notes: [
    // Uptime-latest: the newest notes are from Uptime (-3), on the case id.
    n(8000015, CASE_ID, '11/30/26 06:01 pm EST', uptime(1), [amazon(1), dealer(1), dealer(2)]),
    n(8000014, CASE_ID, '11/28/26 09:23 am EST', amazon(2), [uptime(1), dealer(1)]),
    n(8000013, CASE_ID, '11/24/26 12:51 pm EST', uptime(1), [amazon(1)]),
    // 10 Bergey's notes at groupId -1 (two system-generated; the 4th roster person appears only there).
    n(8000012, CASE_ID, '11/17/26 09:01 am EST', dealer(0), [amazon(3)]),
    n(8000011, CASE_ID, '11/16/26 02:35 pm EST', dealer(0), [amazon(1), dealer(3)], { system_generated: true }),
    n(8000010, CASE_ID, '11/13/26 07:15 am EST', dealer(0), [uptime(2)]),
    n(8000009, CASE_ID, '11/09/26 01:44 pm EST', dealer(0), [amazon(4), uptime(2)]),
    n(8000008, CASE_ID, '11/02/26 09:24 am EST', dealer(0), [amazon(1)], { system_generated: true }),
    n(8000007, CASE_ID, '11/01/26 09:00 am EST', dealer(0), [uptime(3)]),
    n(8000006, CASE_ID, '10/31/26 09:00 am EST', dealer(4), [amazon(5)]),
    n(8000005, PARENT, '10/30/26 09:00 am EST', dealer(5), [amazon(5), dealer(8)]),
    n(8000004, PARENT, '10/29/26 09:00 am EST', dealer(6), [amazon(5)]),
    n(8000003, PARENT, '10/28/26 09:00 am EST', dealer(7), [amazon(5)]),
    // A draft never counts; the separate Uptime-only sub-case adds nobody dealer-side.
    n(8000002, CASE_ID, '12/01/26 09:00 am EST', { id: cid(920), name: 'Draft Dealer', groupId: -1 }, [], { draft: true }),
    n(8000001, SUBCASE, '11/20/26 09:00 am EST', uptime(1), [uptime(2)]),
  ] };
  const api = (byFilter, feed = FEED) => ({
    getActivityLogs: vi.fn(async () => feed),
    getEstimateContacts: vi.fn(async () => { throw new Error('groups endpoint must not be called'); }),
    apiGetForCase: vi.fn(async (_u, p) => {
      const f = /[?&]filter=([a-z_]+)&/.exec(p)[1];
      return byFilter[f] === undefined ? [] : byFilter[f];
    }),
  });
  const ids = (r) => r.contacts.map((c) => c.id);

  it('the probe feed engages 9 dealer-side people (drafts excluded)', () => {
    expect([...require('../src/writes/decisiv-recipients').engagedDealerIds(FEED)].sort()).toEqual([...ENG].sort());
  });

  it('212-entry directory on both filters -> the 4 engaged people, scoped:engagement, case id from the latest note', async () => {
    const a = api({ subcase_dealer: DIR_212, dealer: DIR_212 });
    dr._setDepsForTest({ api: a, log: () => {} });
    const r = await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR });
    expect(r).toMatchObject({ ok: true, caseId: CASE_ID, filter: 'subcase_dealer', scoped: 'engagement' });
    expect(ids(r)).toEqual(IN_ROSTER);   // includes the one at index 205, past the MAX_ROSTER cap
    expect(JSON.stringify(r)).not.toContain('@');
    expect(a.getActivityLogs).toHaveBeenCalledTimes(1);
    expect(a.apiGetForCase.mock.calls.map(filterOf)).toEqual(['subcase_dealer', 'dealer']);
    expect(a.apiGetForCase.mock.calls.every((c) => c[1].includes('estimate_id=' + CASE_ID + '&group_id=-1&'))).toBe(true);
  });

  it('172-entry directory -> the same 4 engaged people', async () => {
    dr._setDepsForTest({ api: api({ subcase_dealer: DIR_172, dealer: DIR_172 }), log: () => {} });
    const r = await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR });
    expect(r).toMatchObject({ ok: true, caseId: CASE_ID, scoped: 'engagement' });
    expect(ids(r)).toEqual(IN_ROSTER);
  });

  it('withEngagement still adds the ranked engagement for the suggestion', async () => {
    dr._setDepsForTest({ api: api({ subcase_dealer: DIR_212, dealer: DIR_212 }), log: () => {} });
    const r = await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR }, { withEngagement: true });
    expect(r.scoped).toBe('engagement');
    expect(Array.isArray(r.engaged) && r.engaged.length > 0).toBe(true);
  });

  it('an engaged person whose roster entry is Amazon-side is not kept', async () => {
    const dir = DIR_212.map((c) => (c.id === IN_ROSTER[1] ? Object.assign({}, c, { sub_group: 'Amazon Escalation' }) : c));
    dr._setDepsForTest({ api: api({ subcase_dealer: dir, dealer: dir }), log: () => {} });
    expect(ids(await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR }))).toEqual([IN_ROSTER[0], IN_ROSTER[2], IN_ROSTER[3]]);
  });

  it('directory with no engaged person on it -> DECISIV_ROSTER_TOO_BROAD (fails closed)', async () => {
    const dir = directory(212, []);
    dr._setDepsForTest({ api: api({ subcase_dealer: dir, dealer: directory(172, []) }), log: () => {} });
    expect(await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR })).toEqual({ ok: false, code: 'DECISIV_ROSTER_TOO_BROAD' });
  });

  it('a feed with no dealer-side engagement (Uptime / Amazon only) -> DECISIV_ROSTER_TOO_BROAD', async () => {
    const feed = { notes: FEED.notes.filter((x) => x.from.groupId !== -1).map((x) => Object.assign({}, x, { recipients: x.recipients.filter((p) => p.groupId !== -1) })) };
    dr._setDepsForTest({ api: api({ subcase_dealer: DIR_212, dealer: DIR_212 }, feed), log: () => {} });
    expect(await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR })).toEqual({ ok: false, code: 'DECISIV_ROSTER_TOO_BROAD' });
  });

  it('a case-sized list on the other filter still wins over scoping (no scoped flag)', async () => {
    dr._setDepsForTest({ api: api({ subcase_dealer: DIR_212, dealer: many(30, 300) }), log: () => {} });
    const r = await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR });
    expect(r).toMatchObject({ ok: true, caseId: CASE_ID, filter: 'dealer' });
    expect('scoped' in r).toBe(false);
    expect(r.contacts).toHaveLength(30);
  });

  it('caseIdHint never changes the roster id or the reply target; it is only logged', async () => {
    for (const [hint, said] of [[SUBCASE, 'differs from the case id'], [CASE_ID, 'matches the case id'], ['', 'none'], ['x1', 'none']]) {
      const logs = [];
      const a = api({ subcase_dealer: DIR_212, dealer: DIR_212 });
      dr._setDepsForTest({ api: a, log: (m) => logs.push(m) });
      const r = await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR, caseIdHint: hint });
      expect(r).toMatchObject({ ok: true, caseId: CASE_ID, scoped: 'engagement' });
      expect(a.apiGetForCase).toHaveBeenCalledTimes(2);
      expect(a.apiGetForCase.mock.calls.some((c) => c[1].includes('estimate_id=' + SUBCASE + '&'))).toBe(false);
      expect(logs).toContain('[decisiv-reply] case id hint: ' + said);
    }
  });

  it('the scoped roster builds a reply to the case id with to_group_id -1', async () => {
    dr._setDepsForTest({ api: api({ subcase_dealer: DIR_212, dealer: DIR_212 }), log: () => {} });
    const r = await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR });
    const latest = await dr.latestNoteId({ estimateId: PARENT, srUrl: PSR });
    expect(latest.noteId).toBe('8000015');
    const { path: p, body } = dr.buildReplyRequest({ caseId: r.caseId, estimateId: PARENT, text: 'x', recipients: r.contacts.slice(0, 2) }, latest.noteId);
    expect(p).toBe('/mobilecomm/api/estimates/' + CASE_ID + '/notes/8000015/reply.json');
    expect(body.subject_id).toBe(Number(CASE_ID));
    expect(body.note.recipients.every((x) => x.to_group_id === -1)).toBe(true);
    expect(body.group_id).toBe(-1);
  });

  it('logs carry codes and counts only (no names, emails or UUIDs)', async () => {
    const logs = [];
    dr._setDepsForTest({ api: api({ subcase_dealer: DIR_212, dealer: DIR_212 }), log: (m) => logs.push(m) });
    await dr.loadCaseRoster({ estimateId: PARENT, srUrl: PSR, caseIdHint: SUBCASE });
    expect(logs).toContain('[decisiv-reply] roster subcase_dealer scoped by engagement: engaged=9 kept=4');
    const all = logs.join('\n');
    expect(all).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(all).not.toMatch(/Dealer Person|Directory \d|@/);
  });

  it('DIRECTORY_SIZE stays 120', () => {
    expect(dr.DIRECTORY_SIZE).toBe(120);
  });
});

describe('postApproved', () => {
  const P = '/mobilecomm/api/estimates/1000001/notes/5000001/reply.json';
  it('no token or a fake token never calls the POST', async () => {
    const api = { apiPostForCase: vi.fn(async () => ({})) };
    dr._setDepsForTest({ api });
    expect(await dr.postApproved(SR, P, {}, undefined)).toEqual({ ok: false, code: 'DECISIV_NOT_APPROVED' });
    expect(await dr.postApproved(SR, P, {}, {})).toEqual({ ok: false, code: 'DECISIV_NOT_APPROVED' });
    expect(api.apiPostForCase).not.toHaveBeenCalled();
  });
  it('a live token posts once to the reply path', async () => {
    const api = { apiPostForCase: vi.fn(async () => ({ notes: [{ id: 5000099 }] })) };
    dr._setDepsForTest({ api, isApprovalToken: () => true });
    const r = await dr.postApproved(SR, P, { a: 1 }, {});
    expect(r).toEqual({ ok: true, json: { notes: [{ id: 5000099 }] } });
    expect(api.apiPostForCase).toHaveBeenCalledWith(SR, P, { a: 1 });
  });
  it('a non-reply path is refused even with a token', async () => {
    const api = { apiPostForCase: vi.fn() };
    dr._setDepsForTest({ api, isApprovalToken: () => true });
    expect(await dr.postApproved(SR, '/mobilecomm/api/estimates/1/notes.json', {}, {})).toEqual({ ok: false, code: 'DECISIV_BAD_REF' });
    expect(api.apiPostForCase).not.toHaveBeenCalled();
  });
});

describe('static guards', () => {
  const ROOT = path.join(__dirname, '..');
  const SRC = path.join(ROOT, 'src');
  function walk(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (/\.(c?js)$/.test(e.name)) out.push(p);
    }
    return out;
  }
  const files = walk(SRC);
  const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');

  it('the /reply.json literal appears only in src/writes/decisiv-reply.js', () => {
    const hits = files.filter((f) => fs.readFileSync(f, 'utf8').includes('/reply.json')).map(rel);
    expect(hits).toEqual(['src/writes/decisiv-reply.js']);
  });
  it('apiPostForCase appears only in the transport and src/writes/decisiv-reply.js', () => {
    const hits = files.filter((f) => fs.readFileSync(f, 'utf8').includes('apiPostForCase')).map(rel).sort();
    expect(hits).toEqual(['src/scrapers/decisiv_api.js', 'src/writes/decisiv-reply.js']);
  });
  it('no automated path (autopilot, scheduler, dbr, health, asana, ai) names decisivReply or decisiv-reply', () => {
    const auto = files.filter((f) => /^src\/(autopilot|scheduler|dbr|health|asana|ai)\//.test(rel(f)));
    expect(auto.length).toBeGreaterThan(0);
    const bad = auto.filter((f) => /decisivReply|decisiv-reply/.test(fs.readFileSync(f, 'utf8'))).map(rel);
    expect(bad).toEqual([]);
  });
  it('the transport never requires anything under src/writes/', () => {
    const src = fs.readFileSync(path.join(SRC, 'scrapers', 'decisiv_api.js'), 'utf8');
    expect(src).not.toMatch(/require\(\s*['"][^'"]*writes\//);
  });
});
