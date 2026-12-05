// tests/contact-book-people-dom.test.js: Contact Book People tab (DESIGN 11.3, 10, 16). Fake DOM (it does not parse
// HTML): pure strings are asserted and the single delegated click / change listeners are driven with stub targets.
// Injected fake IPC; no Slack, no network. Also guards that the vendor add/edit forms and the paste parsers are gone.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ExtElement } from './fixtures/zoom/fake-dom-ext.js';

const P = await import('../renderer/src/js/components/contact-book-people-logic.js');
const V = await import('../renderer/src/js/components/contact-book-people.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
const XSS = '<img src=x onerror=alert(1)>"\'&';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

const C = (o) => Object.assign({ type: 'slack', enabled: true, autoReply: 'on', lifecyclePermission: 'not_allowed', createWrPermission: 'not_allowed', operators: [], domiciles: [] }, o);
const CONTACTS = [
  C({ id: 'n1', slackId: 'UNEW1', name: 'Sam Rivera', company: 'Amazon', title: 'Transport Spec., ROC, MCS', email: 'sam@amazon.com', identityType: 'unknown' }),
  C({ id: 'n2', slackId: 'UBOT', name: 'Robo', identityType: 'unknown', slackFlags: { bot: true } }),
  C({ id: 'c1', slackId: 'UCAR', name: 'Jane Carrier', company: 'Sharpfleet LLC', title: 'Dispatcher', email: 'jane@sharpfleet.com', timezone: 'America/New_York', identityType: 'carrier', operators: ['TUZR'], domiciles: ['ABE40', 'AVP40'],
    lifecyclePermission: 'may_request', phone: '+14845550134', slackPhone: '+14845550199', primaryForTickets: true, locks: { phone: { by: 'operator', at: '2026-05-01T00:00:00Z', via: 'edit' } },
    suggestedChanges: { identityType: { value: 'internal' } } }),
  C({ id: 'i1', slackId: 'UINT', name: XSS, company: XSS, title: XSS, identityType: 'internal', operators: ['*'], domiciles: ['*'], coverMe: true }),
  C({ id: 'm1', slackId: 'UMCS', name: 'Buddy', identityType: 'mcs', operators: ['*'], domiciles: ['*'], autoReply: 'off' }),
  C({ id: 'v1', slackId: 'UVEN', name: 'Ta Petro', identityType: 'vendor', operators: ['TUZR'], domiciles: [] }),
  C({ id: 'h1', slackId: 'UHID', name: 'Hidden One', identityType: 'internal', hidden: true }),
  { id: 'r1', type: 'person', name: 'Roster Rita', email: 'rita@amazon.com', identityType: 'internal', operators: ['TUZR'], domiciles: ['ABE40'], source: 'fas-roster' },
  { id: 'd1', type: 'domicile', name: 'ABE40' },
];

function makeApi(over) {
  const api = {
    contacts: { getAll: vi.fn(async () => CONTACTS), update: vi.fn(async () => ({ ok: true })) },
    people: {
      suggestions: vi.fn(async () => ({ ok: true, suggestions: { n1: { role: 'internal', confidence: 'high', reasons: ['@amazon.com email'], alt: { role: 'mcs', reason: 'title mentions MCS/ROC' } }, n2: { role: 'hide', reasons: ['bot'] } } })),
      needsReply: vi.fn(async () => ({ ok: true, counts: { m1: 2 } })),
      history: vi.fn(async () => ({ ok: true, entries: [{ at: '2026-05-02T10:00:00Z', actor: 'operator', field: 'phone', to: '***-0134' }, { at: '2026-05-01T10:00:00Z', actor: 'auto', field: 'title', to: XSS }] })),
      rolePreview: vi.fn(async () => ({ ok: true, changes: [{ field: 'identityType', from: 'unknown', to: 'internal', widening: false }], blocked: [], conflicts: [], hash: 'abcdef0123456789' })),
      roleApply: vi.fn(async () => ({ ok: true })),
      bulkPreview: vi.fn(async () => ({ ok: true, items: [{ id: 'c1', name: 'Jane Carrier', changes: [{ field: 'autoReply', from: 'on', to: 'off' }] }], skipped: [{ id: 'v1', reason: 'NO_CHANGE' }], hash: '0123456789abcdef' })),
      bulkApply: vi.fn(async () => ({ ok: true, applied: 1, failed: [], skipped: [] })),
      overview: vi.fn(async () => ({ ok: true, roles: { carrier: { total: 1, lifecycle: { may_request: 1, trusted_autonomous: 0, not_allowed: 0 }, createWr: { may_request: 0, trusted_autonomous: 0, not_allowed: 1 }, coverOn: 0, autoReplyOff: 0, scopeAll: 0, scopeLimited: 1 } } })),
      acceptSuggestion: vi.fn(async () => ({ ok: true })), dismissSuggestion: vi.fn(async () => ({ ok: true })), unlock: vi.fn(async () => ({ ok: true })),
      dismissRoleSuggestion: vi.fn(async () => ({ ok: true })), markHandled: vi.fn(async () => ({ ok: true })), backfill: vi.fn(async () => ({ ok: true })),
    },
    avatars: { getMany: vi.fn(async () => ({ ok: true, avatars: { UCAR: { hash: '0123456789abcdef', dataUrl: PNG }, UINT: { hash: 'fedcba9876543210', dataUrl: 'javascript:alert(1)' }, UMCS: null } })) },
  };
  return Object.assign(api, over || {});
}
async function mount(o) {
  const root = new ExtElement('people-root', 'div', null);
  const api = (o && o.api) || makeApi();
  const onMessage = vi.fn();
  const toast = { show: vi.fn() };
  const view = V.createPeopleView(root, { api, toast, onMessage, onEmail: vi.fn() });
  await view.activate();
  return { root, api, view, toast, onMessage };
}
function tg(action, ds, id, extra) {
  const t = Object.assign({ dataset: Object.assign({ action }, ds || {}), value: '', checked: false }, extra || {});
  const idEl = id ? { dataset: { id } } : null;
  t.closest = (sel) => (sel === '[data-action]' ? t : (sel === '[data-id]' ? idEl : null));
  return t;
}
const click = async (root, t) => { root.dispatch('click', { target: t }); await flush(); };
const change = async (root, t) => { root.dispatch('change', { target: t }); await flush(); };

describe('People tab logic (pure)', () => {
  it('role chips carry counts; New = unclassified; hidden and archived live under More', () => {
    const n = P.groupCounts(CONTACTS);
    expect(n).toEqual({ new: 2, mcs: 1, internal: 2, carrier: 1, vendor: 1, more: 1 });
  });
  it('People = slack + roster person; a roster person shows initials, scope chips and a disabled auto-reply toggle', () => {
    expect(P.isPerson(CONTACTS.find((c) => c.id === 'r1'))).toBe(true);
    expect(P.isPerson(CONTACTS.find((c) => c.id === 'd1'))).toBe(false);
    expect(P.filterPeople(CONTACTS, { chip: 'internal' }).map((c) => c.id)).toContain('r1');
    const html = P.rowHtml(CONTACTS.find((c) => c.id === 'r1'), { avatars: {} });
    expect(html).toContain('Roster Rita');
    expect(html).toContain('>RR<');
    expect(html).toContain('TUZR');
    expect(html).toContain('ABE40');
    expect(html).toMatch(/data-action="autoreply"[^>]*disabled/);
    expect(P.detailHtml(CONTACTS.find((c) => c.id === 'r1'), {}, {})).toMatch(/data-action="draft-autoreply"[^>]*disabled/);
    expect(P.rowHtml(CONTACTS.find((c) => c.id === 'm1'), {})).not.toMatch(/data-action="autoreply"[^>]*disabled/);
  });
  it('filters by chip and by search over name, email, company, title and Slack id', () => {
    expect(P.filterPeople(CONTACTS, { chip: 'carrier' }).map((c) => c.id)).toEqual(['c1']);
    expect(P.filterPeople(CONTACTS, { chip: 'more' }).map((c) => c.id)).toEqual(['h1']);
    expect(P.filterPeople(CONTACTS, { chip: 'carrier', query: 'sharpfleet' }).length).toBe(1);
    expect(P.filterPeople(CONTACTS, { chip: 'carrier', query: 'ucar' }).length).toBe(1);
    expect(P.filterPeople(CONTACTS, { chip: 'carrier', query: 'nobody' }).length).toBe(0);
  });
  it('escapes XSS strings in rows, the New row, the detail drawer and history', () => {
    const x = CONTACTS[3];
    const html = P.rowHtml(x, {}) + P.newRowHtml(Object.assign({}, x, { identityType: 'unknown' }), { role: 'internal', reasons: [XSS], alt: { role: 'mcs', reason: XSS } }, {}) + P.detailHtml(x, {}, { history: [{ at: 'x', actor: XSS, field: XSS, to: XSS, note: XSS }] });
    expect(html).not.toContain('<img'); expect(html).toContain('&lt;img');
  });
  it('photo: a data: image URL renders an img; anything else falls back to initials', () => {
    expect(P.avatarHtml(CONTACTS[2], { UCAR: { dataUrl: PNG } })).toContain('<img src="' + PNG);
    expect(P.avatarHtml(CONTACTS[2], { UCAR: { dataUrl: 'https://evil.example/x.png' } })).toContain('>JC<');
    expect(P.avatarHtml(CONTACTS[2], { UCAR: { dataUrl: 'javascript:alert(1)' } })).not.toContain('<img');
    expect(P.avatarHtml(CONTACTS[2], {})).toContain('>JC<');
    expect(P.avatarHtml(C({ slackId: 'U1', name: '' }), null)).toContain('>?<');
  });
  it('row shows scope chips, permissions, primary star only for carriers, auto-reply and Needs reply', () => {
    const jane = P.rowHtml(CONTACTS[2], {});
    expect(jane).toContain('TUZR'); expect(jane).toContain('ABE40'); expect(jane).toContain('Lifecycle: May request'); expect(jane).toContain('WR: Not allowed'); expect(jane).toContain('Primary');
    expect(P.rowHtml(Object.assign({}, CONTACTS[3], { primaryForTickets: true }), {})).not.toContain('Primary');
    const mcs = P.rowHtml(CONTACTS[4], { needsReply: { m1: 2 } });
    expect(mcs).toContain('Needs reply (2)'); expect(mcs).toContain('data-value="on"'); expect(mcs).toContain('>Off<');
    expect(P.rowHtml(CONTACTS[3], {})).toContain('>All<');
  });
  it('phone and Primary controls appear only for carriers; Slack phone suggestion has Use', () => {
    const carrier = P.detailHtml(CONTACTS[2], {}, {});
    expect(carrier).toContain('Primary contact for tickets'); expect(carrier).toContain('Slack has +14845550199'); expect(carrier).toContain('use-slack-phone');
    const internal = P.detailHtml(CONTACTS[3], {}, {});
    expect(internal).not.toContain('Primary contact for tickets'); expect(internal).not.toContain('data-field="phone"');
  });
  it('detail shows lock icons with the date, suggested changes, history and the vendor lock text', () => {
    const d = P.detailHtml(CONTACTS[2], {}, { history: [{ at: '2026-05-02T10:00:00Z', actor: 'operator', field: 'phone', to: '***-0134' }] });
    expect(d).toContain('data-action="unlock"'); expect(d).toContain('you set this on 2026-05-01'); expect(d).toContain('Slack says identityType: internal');
    expect(d).toContain('accept-suggestion'); expect(d).toContain('dismiss-suggestion'); expect(d).toContain('***-0134');
    const v = P.detailHtml(CONTACTS[5], {}, {});
    expect(v).toContain('never allowed for a vendor'); expect(v).toContain('disabled');
  });
  it('Trusted radios appear only after the Advanced confirmation', () => {
    expect(P.detailHtml(CONTACTS[2], {}, {})).not.toContain('data-value="trusted_autonomous"');
    expect(P.detailHtml(CONTACTS[2], {}, { advanced: true, trustedAck: true })).toContain('data-value="trusted_autonomous"');
  });
  it('overview table, bulk modal and role preview render', () => {
    expect(P.overviewHtml({ ok: true, roles: { carrier: { total: 3, lifecycle: { may_request: 2, trusted_autonomous: 1 }, createWr: {}, coverOn: 0, autoReplyOff: 1, scopeAll: 0, scopeLimited: 3 } } })).toContain('<td>Carrier</td>');
    const b = P.bulkModalHtml({ ids: ['a', 'b'], change: { autoReply: 'off' }, preview: { ok: true, items: [{ id: 'a', name: 'A', changes: [{ field: 'autoReply', from: 'on', to: 'off' }] }], skipped: [{ id: 'b', reason: 'NO_CHANGE' }] } });
    expect(b).toContain('Bulk edit'); expect(b).toContain('Apply to 1'); expect(b).toContain('Skipped b: NO_CHANGE');
    expect(P.rolePreviewHtml({ ok: true, changes: [{ field: 'x', from: 'a', to: 'b', widening: true }], blocked: [], conflicts: [{ id: 'z', name: 'Zed' }] })).toContain('Demote them and apply');
  });
});

describe('People tab view', () => {
  it('one delegated click and one change listener; New is the default group with suggestions', async () => {
    const { root } = await mount();
    expect(root.listeners.click.length).toBe(1); expect(root.listeners.change.length).toBe(1);
    expect(root.innerHTML).toContain('Suggested: Internal (@amazon.com email)'); expect(root.innerHTML).toContain('Confirm Internal'); expect(root.innerHTML).toContain('Make MCS Buddy');
    expect(root.innerHTML).toContain('Suggested: Hide');
  });
  it('one-click confirm previews, then applies with the preview hash', async () => {
    const { root, api } = await mount();
    await click(root, tg('confirm-role', { role: 'internal' }, 'n1'));
    expect(api.people.rolePreview).toHaveBeenCalledWith({ id: 'n1', role: 'internal' });
    expect(api.people.roleApply).toHaveBeenCalledWith({ id: 'n1', role: 'internal', expectHash: 'abcdef0123456789' });
  });
  it('a blocked preview (carrier needs a scope) opens the detail instead of applying', async () => {
    const api = makeApi();
    api.people.rolePreview.mockResolvedValueOnce({ ok: true, changes: [], blocked: [{ message: 'Scope required' }], conflicts: [], hash: 'abcdef0123456789' });
    const { root, view } = await mount({ api });
    await click(root, tg('confirm-role', { role: 'carrier' }, 'n1'));
    expect(api.people.roleApply).not.toHaveBeenCalled();
    expect(view.state.detailId).toBe('n1'); expect(root.innerHTML).toContain('Scope required');
  });
  it('a stale hash from main is reported, nothing is retried silently', async () => {
    const api = makeApi();
    api.people.roleApply.mockResolvedValueOnce({ ok: false, code: 'STALE_PREVIEW' });
    const { root, toast } = await mount({ api });
    await click(root, tg('confirm-role', { role: 'internal' }, 'n1'));
    expect(toast.show).toHaveBeenCalled(); expect(api.people.roleApply).toHaveBeenCalledTimes(1);
  });
  it('Hide, Archive and Not now write only what the click says', async () => {
    const { root, api } = await mount();
    await click(root, tg('hide', {}, 'n2'));
    expect(api.contacts.update).toHaveBeenLastCalledWith({ id: 'n2', hidden: true });
    await click(root, tg('archive', {}, 'n2'));
    expect(api.contacts.update).toHaveBeenLastCalledWith({ id: 'n2', archived: true, enabled: false });
    await click(root, tg('not-now', { role: 'internal' }, 'n1'));
    expect(api.people.dismissRoleSuggestion).toHaveBeenCalledWith({ id: 'n1', role: 'internal' });
  });
  it('auto-reply toggle writes an operator update and Mark handled calls main', async () => {
    const { root, api } = await mount();
    await click(root, tg('chip', { key: 'mcs' }));
    await click(root, tg('autoreply', { value: 'on' }, 'm1'));
    expect(api.contacts.update).toHaveBeenLastCalledWith({ id: 'm1', autoReply: 'on' });
    await click(root, tg('mark-handled', {}, 'm1'));
    expect(api.people.markHandled).toHaveBeenCalledWith({ contactId: 'm1' });
  });
  it('chips switch groups; search filters; More shows hidden people', async () => {
    const { root, view } = await mount();
    await click(root, tg('chip', { key: 'carrier' }));
    expect(root.innerHTML).toContain('Jane Carrier'); expect(root.innerHTML).not.toContain('Sam Rivera');
    await change(root, tg('search', {}, '', { value: 'nobody' }));
    expect(root.innerHTML).toContain('Nobody in this group.');
    await change(root, tg('search', {}, '', { value: '' }));
    await click(root, tg('chip', { key: 'more' }));
    expect(root.innerHTML).toContain('Hidden One'); expect(view.state.chip).toBe('more');
  });
  it('detail: draft edits, scope chips, phone Use, then Save sends one patch of only the changed fields', async () => {
    const { root, api, view } = await mount();
    await click(root, tg('chip', { key: 'carrier' }));
    await click(root, tg('open', {}, 'c1'));
    expect(api.people.history).toHaveBeenCalledWith({ contactId: 'c1', limit: 10 });
    expect(root.innerHTML).toContain('***-0134');
    await change(root, tg('draft', { field: 'lifecyclePermission', value: 'not_allowed' }, 'c1'));
    await click(root, tg('use-slack-phone', {}, 'c1'));
    await change(root, tg('draft-bool', { field: 'primaryForTickets' }, 'c1', { checked: false }));
    await change(root, tg('scope-add', { kind: 'domiciles' }, 'c1', { value: 'buf' }));
    await click(root, tg('scope-remove', { kind: 'domiciles', value: 'AVP40' }, 'c1'));
    expect(view.state.draft.domiciles).toEqual(['ABE40', 'BUF']);
    await click(root, tg('save', {}, 'c1'));
    expect(api.contacts.update).toHaveBeenCalledWith({ id: 'c1', lifecyclePermission: 'not_allowed', phone: '+14845550199', primaryForTickets: false, domiciles: ['ABE40', 'BUF'] });
    expect(view.state.detailId).toBe('');
  });
  it('Trusted cannot be picked without the Advanced confirmation; a vendor cannot get any permission', async () => {
    const { root, view } = await mount();
    await click(root, tg('chip', { key: 'carrier' }));
    await click(root, tg('open', {}, 'c1'));
    await change(root, tg('draft', { field: 'lifecyclePermission', value: 'trusted_autonomous' }, 'c1'));
    expect(view.state.draft.lifecyclePermission).toBeUndefined();
    await click(root, tg('advanced', {}, 'c1'));
    await change(root, tg('ack-trusted', {}, 'c1', { checked: true }));
    await change(root, tg('draft', { field: 'lifecyclePermission', value: 'trusted_autonomous' }, 'c1'));
    expect(view.state.draft.lifecyclePermission).toBe('trusted_autonomous');
    await click(root, tg('chip', { key: 'vendor' }));
    await click(root, tg('open', {}, 'v1'));
    await change(root, tg('draft', { field: 'createWrPermission', value: 'may_request' }, 'v1'));
    expect(view.state.draft.createWrPermission).toBeUndefined();
  });
  it('locks and suggested changes call the main handlers', async () => {
    const { root, api } = await mount();
    await click(root, tg('chip', { key: 'carrier' }));
    await click(root, tg('open', {}, 'c1'));
    await click(root, tg('unlock', { field: 'phone' }, 'c1'));
    expect(api.people.unlock).toHaveBeenCalledWith({ id: 'c1', field: 'phone' });
    await click(root, tg('accept-suggestion', { field: 'identityType' }, 'c1'));
    expect(api.people.acceptSuggestion).toHaveBeenCalledWith({ id: 'c1', field: 'identityType' });
    await click(root, tg('dismiss-suggestion', { field: 'identityType' }, 'c1'));
    expect(api.people.dismissSuggestion).toHaveBeenCalledWith({ id: 'c1', field: 'identityType' });
  });
  it('bulk: select, preview, then apply with the preview hash; stale hash re-previews', async () => {
    const { root, api, view } = await mount();
    await click(root, tg('chip', { key: 'carrier' }));
    await change(root, tg('select', {}, 'c1', { checked: true }));
    expect(root.innerHTML).toContain('1 selected');
    await click(root, tg('bulk-open', {}));
    await click(root, tg('bulk-set', { field: 'autoReply', value: 'off' }));
    expect(api.people.bulkPreview).toHaveBeenCalledWith({ ids: ['c1'], change: { autoReply: 'off' } });
    expect(root.innerHTML).toContain('Apply to 1');
    api.people.bulkApply.mockResolvedValueOnce({ ok: false, code: 'STALE_PREVIEW' });
    await click(root, tg('bulk-apply', {}));
    expect(api.people.bulkApply).toHaveBeenCalledWith({ ids: ['c1'], change: { autoReply: 'off' }, expectHash: '0123456789abcdef' });
    expect(api.people.bulkPreview).toHaveBeenCalledTimes(2);
    await click(root, tg('bulk-apply', {}));
    expect(view.state.bulk).toBeNull(); expect(view.state.selected.size).toBe(0);
  });
  it('overview table loads on demand; backfill calls main; Message and Email use the shell callbacks', async () => {
    const { root, api, onMessage } = await mount();
    await click(root, tg('overview-toggle', {}));
    expect(api.people.overview).toHaveBeenCalled(); expect(root.innerHTML).toContain('<td>Carrier</td>');
    await click(root, tg('backfill', {}));
    expect(api.people.backfill).toHaveBeenCalled();
    await click(root, tg('chip', { key: 'carrier' }));
    await click(root, tg('slack-msg', {}, 'c1'));
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }));
  });
  it('photos: main supplies data URLs; initials show for missing or unsafe photos', async () => {
    const { root, api } = await mount();
    expect(api.avatars.getMany).toHaveBeenCalledWith(expect.objectContaining({ size: 72 }));
    await click(root, tg('chip', { key: 'carrier' }));
    expect(root.innerHTML).toContain('<img src="' + PNG);
    await click(root, tg('chip', { key: 'internal' }));
    expect(root.innerHTML).not.toContain('javascript:');
  });
});

describe('vendor add/edit forms and paste parsers are removed', () => {
  it('the shell and the People tab contain no vendor form or parser code', () => {
    const dir = path.join(ROOT, 'renderer/src/js/components');
    for (const f of ['contact-book.js', 'contact-book-people.js', 'contact-book-people-logic.js']) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(src).not.toMatch(/_parsePastedDealers|_aiParseDealers|_parseDealerBlock|cb-add-vendor|cb-v-name|_addVendor/);
    }
    expect(fs.readFileSync(path.join(dir, 'contact-book.js'), 'utf8')).toMatch(/export async function searchContacts/);
  });
});
