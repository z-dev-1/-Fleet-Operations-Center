// tests/decisiv-reply-ipc.test.js — decisiv:reply-roster / decisiv:reply
// (src/ipc/relay-writes.js). The ref must be a PACCAR estimate URL matching the
// estimate id; the post re-reads the roster in main, refuses unknown ids and a
// changed case id, takes names from the roster, and stages through the real
// write gate (decisivReply, interactive). electron is a stub; the Decisiv
// transport is a mock. Synthetic ids and names only.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);

// ── electron stub (captures ipcMain handlers; no windows) ───────────────────
const handlers = {};
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath, filename: electronPath, loaded: true,
  exports: {
    ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } },
    BrowserWindow: { getAllWindows: () => [] },
    session: { defaultSession: { fetch: vi.fn(), cookies: { get: async () => [] } } },
    app: { getPath: () => os.tmpdir() },
  },
};

const tmpDir = path.join(os.tmpdir(), 'decisiv-reply-ipc-' + process.pid);
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const gate = require('../src/writes/write-gate');
const dr = require('../src/writes/decisiv-reply');

const sent = [];
const win = { isDestroyed: () => false, webContents: { send: vi.fn((ch, d) => sent.push({ ch, d })) } };
require('../src/ipc/relay-writes').registerRelayWritesIPC({ getMainWindow: () => win });

const EST = '1000001';
// The roster id (and reply subject_id) is the estimate id itself.
const CASE = EST;
const SR = 'https://paccarpg.decisiv.net/fleet/estimates/' + EST;
const cid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const ROSTER = [
  { id: cid(1), name: 'Dealer Writer A', email: 'a@example.test', job_role: 'Service Advisor', sub_group: 'Dealer Group A', filter_name: 'dealer' },
  { id: cid(2), name: 'Amazon Staff B', email: 'b@example.test', job_role: 'Fleet Support', sub_group: 'Amazon Staff Group', filter_name: 'fleet_dealer' },
];
const flush = () => new Promise((r) => setImmediate(r));
function memStore() {
  const data = {};
  return { data, load: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d), save: (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); } };
}
function mockApi(over = {}) {
  const api = Object.assign({
    getEstimateContacts: vi.fn(async () => { throw new Error('groups endpoint must not be called'); }),
    apiGetForCase: vi.fn(async () => ROSTER),
    getActivityLogs: vi.fn(async () => ({ notes: [{ id: 5000001, created_at: '11/10/26 10:28 am EST' }, { id: 5000002, created_at: '11/11/26 9:00 am EST' }] })),
    apiPostForCase: vi.fn(async () => ({ notes: [{ id: 5000050 }] })),
  }, over);
  dr._setDepsForTest({ api });
  return api;
}
const post = (o = {}) => Object.assign({ unit: 'U100', estimateId: EST, srUrl: SR, caseId: CASE, text: '  Any ETA?  ', recipients: [cid(1), cid(2)] }, o);

afterEach(() => { sent.length = 0; gate._setDepsForTest({}); gate.setWindowGetter(() => win); dr._setDepsForTest({}); vi.restoreAllMocks(); });

describe('decisiv:reply-roster', () => {
  it('a bad URL, a mismatched id or a non-Decisiv host is refused with no network', async () => {
    const api = mockApi();
    for (const p of [
      { estimateId: EST, srUrl: 'https://evil.example/fleet/estimates/' + EST },
      { estimateId: '999', srUrl: SR },
      { estimateId: EST, srUrl: 'https://dtna.my.site.com/fleet/estimates/' + EST },
      { estimateId: EST, srUrl: 'http://volvopg.asist.decisiv.net/fleet/estimates/' + EST },
      { estimateId: EST },
    ]) {
      expect(await handlers['decisiv:reply-roster']({}, p)).toEqual({ ok: false, code: 'DECISIV_BAD_REF' });
    }
    expect(api.getEstimateContacts).not.toHaveBeenCalled();
    expect(api.apiGetForCase).not.toHaveBeenCalled();
  });

  it('returns the case id and contacts without emails', async () => {
    const api = mockApi();
    const r = await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR });
    expect(r.ok).toBe(true);
    expect(r.caseId).toBe(CASE);
    expect(r.contacts).toEqual([
      { id: cid(1), name: 'Dealer Writer A', jobRole: 'Service Advisor', subGroup: 'Dealer Group A', filterName: 'dealer' },
      { id: cid(2), name: 'Amazon Staff B', jobRole: 'Fleet Support', subGroup: 'Amazon Staff Group', filterName: 'fleet_dealer' },
    ]);
    expect(JSON.stringify(r)).not.toContain('@');
    expect(api.apiGetForCase.mock.calls[0][1]).toContain('estimate_id=' + EST + '&group_id=-1&filter=subcase_dealer&mobile=false');
    expect(api.getEstimateContacts).not.toHaveBeenCalled();
  });

  it('suggests the Service Advisor (ids only); the Amazon-side contact is never suggested', async () => {
    mockApi();
    const r = await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR });
    expect(r.suggested).toEqual({ ids: [cid(1)], tier: 'service_advisor', basis: 'tier', label: 'Service Advisor' });
  });

  it('an SA who authored a feed note is suggested as engaged; engaged-only names and emails never reach the renderer', async () => {
    const roster = [
      { id: cid(1), name: 'Dealer Writer A', job_role: 'Service Advisor', sub_group: 'Dealer Group A', filter_name: 'dealer' },
      { id: cid(3), name: 'Dealer Writer C', job_role: 'Service Advisor', sub_group: 'Dealer Group A', filter_name: 'dealer' },
    ];
    mockApi({
      apiGetForCase: vi.fn(async () => roster),
      getActivityLogs: vi.fn(async () => ({ notes: [{ id: 5000002, created_at: '11/11/26 9:00 am EST',
        from: { groupId: -1, id: cid(3), name: 'Dealer Writer C', email: 'c@example.test', job_role: 'service_advisor' },
        recipients: [{ groupId: -1, id: cid(77), name: 'Engaged Only Person', email: 'e@example.test' }] }] })),
    });
    const r = await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR });
    expect(r.suggested).toMatchObject({ ids: [cid(3)], basis: 'engaged', tier: 'service_advisor' });
    expect(r.suggested.ids.every((id) => r.contacts.some((c) => c.id === id))).toBe(true);
    const s = JSON.stringify(r);
    expect(s).not.toContain('@');
    expect(s).not.toContain('Engaged Only Person');
    expect(r).not.toHaveProperty('engaged');
  });

  it('a Volvo (volvopg.asist) estimate URL is accepted like PACCAR', async () => {
    const api = mockApi();
    const r = await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/' + EST });
    expect(r.ok).toBe(true);
    expect(r.caseId).toBe(CASE);
    expect(r.contacts.length).toBe(2);
    expect(api.apiGetForCase).toHaveBeenCalledTimes(1);
  });

  it('filter=dealer roster is used when subcase_dealer is empty', async () => {
    const api = mockApi({ apiGetForCase: vi.fn(async (_u, p) => (p.includes('filter=dealer&') ? ROSTER : [])) });
    const r = await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR });
    expect(r.ok).toBe(true);
    expect(r.caseId).toBe(EST);
    expect(r.contacts.map((c) => c.id)).toEqual([cid(1), cid(2)]);
    expect(api.apiGetForCase).toHaveBeenCalledTimes(2);
  });

  it('both filters empty -> DECISIV_NO_ROSTER', async () => {
    mockApi({ apiGetForCase: vi.fn(async () => []) });
    expect(await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR })).toEqual({ ok: false, code: 'DECISIV_NO_ROSTER' });
  });

  it('no note on the feed -> DECISIV_NO_NOTE, no roster call', async () => {
    const api = mockApi({ getActivityLogs: vi.fn(async () => ({ notes: [] })) });
    expect(await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR })).toEqual({ ok: false, code: 'DECISIV_NO_NOTE' });
    expect(api.apiGetForCase).not.toHaveBeenCalled();
  });

  it('escalate: true reaches suggestRecipients (SA -> Service Manager); "yes", 1 and absent stay on the SA', async () => {
    const roster = ROSTER.concat([{ id: cid(4), name: 'Dealer Manager D', job_role: 'Service Manager', sub_group: 'Dealer Group A', filter_name: 'dealer' }]);
    mockApi({ apiGetForCase: vi.fn(async () => roster) });
    const r = await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR, escalate: true });
    expect(r.suggested).toEqual({ ids: [cid(4)], tier: 'service_manager', basis: 'escalated', label: 'Service Manager (escalated)' });
    for (const escalate of ['yes', 1, undefined, false]) {
      const s = await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR, escalate });
      expect(s.suggested).toEqual({ ids: [cid(1)], tier: 'service_advisor', basis: 'tier', label: 'Service Advisor' });
    }
  });
});

describe('case id from the latest note (estimate_id differs from the URL id)', () => {
  const NOTE_CASE = '1000200';
  const feed = async () => ({ notes: [{ id: 5000002, estimate_id: Number(NOTE_CASE), created_at: '11/11/26 9:00 am EST' }] });
  function setupGate() {
    gate._setDepsForTest({ store: memStore(), flags: { requireApproval: true }, log: () => {}, notify: () => {} });
    gate.setWindowGetter(() => win);
  }

  it('the roster is read with the note\'s estimate_id and returned as caseId', async () => {
    const api = mockApi({ getActivityLogs: vi.fn(feed) });
    const r = await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR });
    expect(r).toMatchObject({ ok: true, caseId: NOTE_CASE, estimateId: EST });
    expect(api.getActivityLogs).toHaveBeenCalledWith(EST, { srUrl: SR, page: 1, perPage: 50 });
    expect(api.apiGetForCase.mock.calls[0][1]).toContain('estimate_id=' + NOTE_CASE + '&');
    expect(api.apiGetForCase.mock.calls.some((c) => c[1].includes('estimate_id=' + EST + '&'))).toBe(false);
  });

  it('approval grant posts to /estimates/<note case>/notes/<note>/reply.json with subject_id = the note case', async () => {
    const api = mockApi({ getActivityLogs: vi.fn(feed) });
    setupGate();
    const p = handlers['decisiv:reply']({}, post({ caseId: NOTE_CASE }));
    for (let i = 0; i < 5 && !sent.length; i++) await flush();
    await handlers['relayWrites:respond']({}, sent[0].d.id, true);
    const r = await p;
    expect(r).toEqual({ ok: true, outcome: 'sent', id: sent[0].d.id });
    const [, pth, body] = api.apiPostForCase.mock.calls[0];
    expect(pth).toBe('/mobilecomm/api/estimates/' + NOTE_CASE + '/notes/5000002/reply.json');
    expect(body.subject_id).toBe(Number(NOTE_CASE));
    expect(body.reply_to_id).toBe('5000002');
  });
});

// FEAT-5 item 8b: caseIdHint pass-through and the engagement-scoped directory roster.
describe('caseIdHint and engagement scoping', () => {
  const NOTE_CASE = '1000200';
  const ENGAGED = cid(901);
  const DIRECTORY = Array.from({ length: 212 }, (_, i) => ({ id: i === 150 ? ENGAGED : cid(1000 + i), name: 'Directory ' + i,
    email: 'd' + i + '@example.test', job_role: i === 150 ? 'Service Advisor' : '', sub_group: 'Dealer Directory', filter_name: 'subcase_dealer' }));
  const feed = async () => ({ notes: [
    { id: 5000003, estimate_id: Number(NOTE_CASE), created_at: '11/30/26 6:01 pm EST', from: { groupId: -3, id: cid(970), name: 'Uptime User' }, recipients: [] },
    { id: 5000002, estimate_id: Number(NOTE_CASE), created_at: '11/17/26 9:01 am EST', from: { groupId: -1, id: ENGAGED, name: 'Dealer Writer' }, recipients: [{ groupId: -2, id: cid(950), name: 'Amazon User' }] },
  ] });
  function setupGate() {
    gate._setDepsForTest({ store: memStore(), flags: { requireApproval: true }, log: () => {}, notify: () => {} });
    gate.setWindowGetter(() => win);
  }

  it('reply-roster and reply pass a digits caseIdHint to loadCaseRoster; anything else is dropped', async () => {
    mockApi();
    const spy = vi.spyOn(dr, 'loadCaseRoster');
    await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR, caseIdHint: ' 21409444 ' });
    expect(spy.mock.calls[0][0]).toEqual({ estimateId: EST, srUrl: SR, caseIdHint: '21409444' });
    expect(spy.mock.calls[0][1]).toEqual({ withEngagement: true });
    vi.spyOn(gate, 'requestWrite').mockResolvedValue({ ok: true, outcome: 'sent', id: 'rw_1' });
    await handlers['decisiv:reply']({}, post({ caseIdHint: 21409444, recipients: [cid(1)] }));
    expect(spy.mock.calls[1][0]).toEqual({ estimateId: EST, srUrl: SR, caseIdHint: '21409444' });
    for (const bad of ['abc', '', null, {}, '1'.repeat(16)]) {
      await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR, caseIdHint: bad });
      expect(spy.mock.calls[spy.mock.calls.length - 1][0]).toEqual({ estimateId: EST, srUrl: SR });
    }
  });

  it('a directory-sized roster comes back scoped to the engaged dealer person and pre-ticks them', async () => {
    mockApi({ getActivityLogs: vi.fn(feed), apiGetForCase: vi.fn(async () => DIRECTORY) });
    const r = await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR, caseIdHint: NOTE_CASE });
    expect(r).toMatchObject({ ok: true, caseId: NOTE_CASE, estimateId: EST });
    expect(r.contacts.map((c) => c.id)).toEqual([ENGAGED]);
    expect(r.suggested.ids).toEqual([ENGAGED]);
  });

  it('the post re-reads the scoped roster: an engaged id stages and sends, a directory-only id is refused', async () => {
    const api = mockApi({ getActivityLogs: vi.fn(feed), apiGetForCase: vi.fn(async () => DIRECTORY) });
    const spy = vi.spyOn(gate, 'requestWrite');
    expect(await handlers['decisiv:reply']({}, post({ caseId: NOTE_CASE, recipients: [cid(1000)] }))).toEqual({ ok: false, code: 'DECISIV_RECIPIENT_UNKNOWN' });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    setupGate();
    const p = handlers['decisiv:reply']({}, post({ caseId: NOTE_CASE, recipients: [ENGAGED] }));
    for (let i = 0; i < 5 && !sent.length; i++) await flush();
    await handlers['relayWrites:respond']({}, sent[0].d.id, true);
    expect(await p).toMatchObject({ ok: true, outcome: 'sent' });
    const [, pth, body] = api.apiPostForCase.mock.calls[0];
    expect(pth).toBe('/mobilecomm/api/estimates/' + NOTE_CASE + '/notes/5000003/reply.json');
    expect(body.note.recipients).toEqual([{ to_recipient_uuid: ENGAGED, to_user_id: ENGAGED, to_group_id: -1 }]);
  });

  it('a directory with nobody engaged on it fails closed in both handlers', async () => {
    const api = mockApi({ getActivityLogs: vi.fn(feed), apiGetForCase: vi.fn(async () => DIRECTORY.filter((c) => c.id !== ENGAGED)) });
    expect(await handlers['decisiv:reply-roster']({}, { estimateId: EST, srUrl: SR })).toEqual({ ok: false, code: 'DECISIV_ROSTER_TOO_BROAD' });
    const spy = vi.spyOn(gate, 'requestWrite');
    expect(await handlers['decisiv:reply']({}, post({ caseId: NOTE_CASE, recipients: [cid(1000)] }))).toEqual({ ok: false, code: 'DECISIV_ROSTER_TOO_BROAD' });
    expect(spy).not.toHaveBeenCalled();
    expect(api.apiPostForCase).not.toHaveBeenCalled();
  });
});

describe('decisiv:reply', () => {
  it('an unknown recipient id is refused and nothing is staged', async () => {
    mockApi();
    const spy = vi.spyOn(gate, 'requestWrite');
    const r = await handlers['decisiv:reply']({}, post({ recipients: [cid(1), cid(9)] }));
    expect(r).toEqual({ ok: false, code: 'DECISIV_RECIPIENT_UNKNOWN' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('a case id mismatch is refused', async () => {
    mockApi();
    const spy = vi.spyOn(gate, 'requestWrite');
    expect(await handlers['decisiv:reply']({}, post({ caseId: '1000003' }))).toEqual({ ok: false, code: 'DECISIV_CASE_CHANGED' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('no recipients, a non-UUID id or a bad ref is refused', async () => {
    const api = mockApi();
    expect((await handlers['decisiv:reply']({}, post({ recipients: [] }))).code).toBe('DECISIV_NO_RECIPIENTS');
    expect((await handlers['decisiv:reply']({}, post({ recipients: ['x'] }))).code).toBe('DECISIV_NO_RECIPIENTS');
    expect((await handlers['decisiv:reply']({}, post({ srUrl: 'https://dtna.my.site.com/fleet/estimates/' + EST }))).code).toBe('DECISIV_BAD_REF');
    expect((await handlers['decisiv:reply']({}, post({ text: '   ' }))).ok).toBe(false);
    expect(api.apiPostForCase).not.toHaveBeenCalled();
  });

  it('a valid post calls requestWrite once (decisivReply, interactive) with names from the roster', async () => {
    mockApi();
    const spy = vi.spyOn(gate, 'requestWrite').mockResolvedValue({ ok: true, outcome: 'sent', id: 'rw_1' });
    const r = await handlers['decisiv:reply']({}, post({ recipients: [{ id: cid(2), name: 'Injected Name' }, cid(1)] }));
    expect(r).toEqual({ ok: true, outcome: 'sent', id: 'rw_1' });
    expect(spy).toHaveBeenCalledTimes(1);
    const s = spy.mock.calls[0][0];
    expect(s.kind).toBe('decisivReply');
    expect(s.interactive).toBe(true);
    expect(s.origin).toBe('unit-detail-decisiv');
    expect(s.payload).toEqual({ unitId: 'U100', caseId: CASE, estimateId: EST, srUrl: SR, text: 'Any ETA?',
      recipients: [{ id: cid(2), name: 'Amazon Staff B' }, { id: cid(1), name: 'Dealer Writer A' }] });
  });

  function setupGate() {
    gate._setDepsForTest({ store: memStore(), flags: { requireApproval: true }, log: () => {}, notify: () => {} });
    gate.setWindowGetter(() => win);
  }

  it('approval deny through the real gate sends nothing', async () => {
    const api = mockApi();
    setupGate();
    const p = handlers['decisiv:reply']({}, post());
    for (let i = 0; i < 5 && !sent.length; i++) await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0].ch).toBe('relayWrites:approval-request');
    expect(sent[0].d.preview).toContain('  - Dealer Writer A');
    expect(sent[0].d.preview).toContain('  - Amazon Staff B');
    await handlers['relayWrites:respond']({}, sent[0].d.id, false);
    const r = await p;
    expect(r.outcome).toBe('skipped-not-approved');
    expect(api.apiPostForCase).not.toHaveBeenCalled();
    // Read once by the roster re-read (case id from the latest note); not again after the deny.
    expect(api.getActivityLogs).toHaveBeenCalledTimes(1);
  });

  it('approval grant through the real gate posts once to the newest note', async () => {
    const api = mockApi();
    setupGate();
    const p = handlers['decisiv:reply']({}, post());
    for (let i = 0; i < 5 && !sent.length; i++) await flush();
    await handlers['relayWrites:respond']({}, sent[0].d.id, true);
    const r = await p;
    expect(r).toEqual({ ok: true, outcome: 'sent', id: sent[0].d.id });
    expect(api.apiPostForCase).toHaveBeenCalledTimes(1);
    const [u, pth, body] = api.apiPostForCase.mock.calls[0];
    expect(u).toBe(SR);
    expect(pth).toBe('/mobilecomm/api/estimates/' + EST + '/notes/5000002/reply.json');
    expect(body.reply_to_id).toBe('5000002');
    expect(body.subject_id).toBe(Number(EST));
    expect(body.note.recipients).toHaveLength(2);
  });
});
