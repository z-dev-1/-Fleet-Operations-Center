// tests/contact-book-sites-dom.test.js: Contact Book Sites tab (DESIGN 11.2, 16). Fake DOM, pure strings plus the one
// delegated listener driven with stub targets. Injected api; no network.
import { describe, it, expect, vi } from 'vitest';
import { ExtElement } from './fixtures/zoom/fake-dom-ext.js';

const S = await import('../renderer/src/js/components/contact-book-sites-logic.js');
const V = await import('../renderer/src/js/components/contact-book-sites.js');
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const XSS = '<img src=x onerror=alert(1)>';
const NOW = Date.parse('2026-05-10T12:00:00Z');

const SITES = [
  { code: 'ABE40', inLocator: true, how: 'locator', address: '1 Yard Rd, Allentown PA', fasName: 'Allentown', region: 'NE', down: 3, total: 40, hasGate: true, hasKeys: false, contactId: 'c1', onsite: [],
    primaryVendor: { vendor: 'Amerit', source: 'VRE', at: '2026-05-08T12:00:00Z', unitId: '39582', byArea: { tires: 'Goodyear', tow: 'Joe Tow' } },
    gateCode: '#7466', keyLocation: 'lockbox' },
  { code: 'BUF', inLocator: false, how: 'none', address: '', fasName: '', region: '', down: 0, total: 5, hasGate: false, hasKeys: false, contactId: null, onsite: [], primaryVendor: { vendor: 'Ryder', source: 'fleet', n: 6 } },
  { code: 'YTSC01', inLocator: true, how: 'address', address: '9 Fallback Ln', down: 1, total: 2, hasGate: false, hasKeys: false, contactId: 'c3', onsite: ['Amerit'], primaryVendor: null },
  { code: XSS, inLocator: false, how: 'none', address: XSS, down: 0, total: 0, onsite: [XSS], primaryVendor: { vendor: XSS, source: 'RCA', byArea: {} } },
];
const model = { ok: true, sites: SITES };

function makeApi() {
  return {
    sites: vi.fn(async () => model),
    getContacts: vi.fn(async () => [{ id: 'c1', type: 'domicile', name: 'ABE40', street: '1 Yard Rd', city: 'Allentown', state: 'PA', zip: '18101', gateCode: '#7466', keyLocation: 'lockbox' }]),
    addContact: vi.fn(async (c) => ({ ok: true, contact: c })),
    updateContact: vi.fn(async (c) => ({ ok: true, contact: c })),
  };
}
async function mount() {
  const root = new ExtElement('sites-root', 'div', null);
  const api = makeApi();
  const onFindDealers = vi.fn();
  const toast = { show: vi.fn() };
  const form = { dataset: {}, closest: () => null };
  const view = V.createSitesView(root, { api, onFindDealers, toast, now: NOW,
    readForm: () => ({ street: '5 New St', city: 'Easton', state: 'PA', zip: '18040', gateCode: '', keyLocation: '' }) });
  await view.activate();
  return { root, api, view, onFindDealers, toast, form };
}
function target(action, ds, ancestors) {
  const t = { dataset: Object.assign({ action }, ds || {}), value: (ds && ds.value) || '' };
  t.closest = (sel) => (sel === '[data-action]' ? t : (ancestors && ancestors[sel]) || null);
  return t;
}
const siteEl = (code, id) => ({ dataset: { code, id: id || '' } });
const click = async (root, t) => { root.dispatch('click', { target: t }); await flush(); };

describe('Sites tab logic', () => {
  it('merges what main sends: fleet-only and contact-only sites, counts, in-locator status', () => {
    const html = S.sitesHtml(model, { now: NOW });
    expect(html).toContain('ABE40'); expect(html).toContain('in the dealer locator'); expect(html).toContain('not in the locator');
    expect(html).toContain('3 down / 40 units'); expect(html).toContain('BUF');
  });
  it('no address shows "No address yet" with Add address (no contact) or Edit (contact)', () => {
    const buf = S.siteCardHtml(SITES[1], { now: NOW });
    expect(buf).toContain('No address yet'); expect(buf).toContain('Add address'); expect(buf).toContain('data-action="add-site"');
    expect(S.siteCardHtml(Object.assign({}, SITES[1], { contactId: 'c9' }), { now: NOW })).toContain('data-action="edit-site"');
  });
  it('primary vendor line has source and age and the tires / tow areas, labelled by source', () => {
    const html = S.siteCardHtml(SITES[0], { now: NOW });
    expect(html).toContain('Primary vendor: Amerit \u00b7 from AAP VRE \u00b7 updated 2 days ago (WR for 39582)');
    expect(html).toContain('Tires \u2192 Goodyear'); expect(html).toContain('Tow \u2192 Joe Tow');
    expect(S.siteCardHtml(SITES[1], { now: NOW })).toContain('from your fleet (6 units)');
    expect(S.siteCardHtml(SITES[2], { now: NOW })).toContain('On-site vendor: Amerit');
    expect(S.siteCardHtml(SITES[2], { now: NOW })).toContain('address fallback');
  });
  it('NO gate code or key location values reach the list model or the rendered list', () => {
    const m = S.siteModel(SITES[0]);
    expect(JSON.stringify(m)).not.toContain('#7466'); expect(JSON.stringify(m)).not.toContain('lockbox');
    expect(Object.keys(m)).not.toContain('gateCode'); expect(Object.keys(m)).not.toContain('keyLocation');
    const html = S.sitesHtml(model, { now: NOW });
    expect(html).not.toContain('#7466'); expect(html).not.toContain('lockbox');
    expect(html).toContain('Gate code: stored'); expect(html).toContain('Keys: missing');
  });
  it('escapes untrusted strings', () => {
    const html = S.sitesHtml(model, { now: NOW });
    expect(html).not.toContain('<img'); expect(html).toContain('&lt;img');
  });
  it('search filters by code and address', () => {
    expect(S.filterSites(SITES, 'abe').map((s) => s.code)).toEqual(['ABE40']);
    expect(S.filterSites(SITES, 'fallback').map((s) => s.code)).toEqual(['YTSC01']);
    expect(S.filterSites(SITES, '').length).toBe(4);
  });
});

describe('Sites tab view', () => {
  it('one click and one change listener; Find dealers near here hands the code over', async () => {
    const { root, onFindDealers } = await mount();
    expect(root.listeners.click.length).toBe(1); expect(root.listeners.change.length).toBe(1);
    await click(root, target('find-dealers', {}, { '[data-code]': siteEl('ABE40', 'c1') }));
    expect(onFindDealers).toHaveBeenCalledWith('ABE40');
  });
  it('Add address creates a domicile contact through contacts add (exact fields)', async () => {
    const { root, api, view } = await mount();
    await click(root, target('add-site', {}, { '[data-code]': siteEl('BUF') }));
    expect(view.data.editing).toBe('BUF');
    expect(root.innerHTML).toContain('Add address for BUF');
    await click(root, target('save-site', {}, { '.cbs-form': {} }));
    expect(api.addContact).toHaveBeenCalledWith({ type: 'domicile', name: 'BUF', street: '5 New St', city: 'Easton', state: 'PA', zip: '18040', gateCode: '', keyLocation: '' });
    expect(view.data.editing).toBe('');
    expect(api.sites).toHaveBeenCalledTimes(2);
  });
  it('Edit loads the contact by id (gate and keys only in the edit form) and saves through contacts update', async () => {
    const { root, api } = await mount();
    await click(root, target('edit-site', {}, { '[data-code]': siteEl('ABE40', 'c1') }));
    expect(root.innerHTML).toContain('Edit ABE40');
    expect(root.innerHTML).toContain('#7466');
    await click(root, target('save-site', {}, { '.cbs-form': {} }));
    const arg = api.updateContact.mock.calls[0][0];
    expect(arg.id).toBe('c1'); expect(arg.street).toBe('5 New St'); expect(arg.name).toBe('ABE40'); expect(arg.type).toBe('domicile');
  });
  it('a failed save shows a message and keeps the form', async () => {
    const { root, api, toast, view } = await mount();
    api.addContact.mockResolvedValueOnce({ ok: false, error: 'bad' });
    await click(root, target('add-site', {}, { '[data-code]': siteEl('BUF') }));
    await click(root, target('save-site', {}, { '.cbs-form': {} }));
    expect(toast.show).toHaveBeenCalled(); expect(view.data.editing).toBe('BUF');
  });
  it('Cancel closes the form and the search box filters on change', async () => {
    const { root, view } = await mount();
    await click(root, target('add-site', {}, { '[data-code]': siteEl('BUF') }));
    await click(root, target('cancel-site', {}, {}));
    expect(view.data.editing).toBe('');
    root.dispatch('change', { target: Object.assign(target('site-search'), { value: 'abe' }) });
    expect(root.innerHTML).toContain('1 sites');
  });
});
