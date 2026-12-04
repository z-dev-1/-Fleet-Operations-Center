/**
 * contact-book-sites-logic.js: pure view model + HTML for the Sites tab (DESIGN 11.2).
 * The list model comes from dealers:sites and carries only hasGate / hasKeys, never the gate code or key
 * location values. Those values appear only in the edit form, which loads the contact by id.
 */
import { esc } from './contact-book-dealers-logic.js';

export { esc };

const SOURCE_LABEL = { VRE: 'from AAP VRE', RCA: 'from RCA (assigned vendor)', onsite: 'on-site vendor', fleet: 'from your fleet' };

function _ago(iso, nowMs) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const h = Math.max(0, Math.round(((nowMs || Date.now()) - t) / 3600000));
  if (h < 1) return 'just now';
  if (h < 48) return h + ' h ago';
  return Math.round(h / 24) + ' days ago';
}

/** Copy only the safe fields: anything else on the record (for example a stray gateCode) is dropped. */
export function siteModel(raw) {
  const s = raw || {};
  const pv = s.primaryVendor && typeof s.primaryVendor === 'object' ? s.primaryVendor : null;
  return {
    code: String(s.code || ''), inLocator: !!s.inLocator, how: String(s.how || 'none'), address: String(s.address || ''),
    fasName: String(s.fasName || ''), region: String(s.region || ''), down: Number(s.down) || 0, total: Number(s.total) || 0,
    hasGate: !!s.hasGate, hasKeys: !!s.hasKeys, contactId: s.contactId || null, onsite: Array.isArray(s.onsite) ? s.onsite.map(String) : [],
    primaryVendor: pv ? { vendor: String(pv.vendor || ''), source: String(pv.source || ''), at: pv.at || null, unitId: pv.unitId || null, byArea: pv.byArea && typeof pv.byArea === 'object' ? pv.byArea : {}, n: pv.n || null } : null,
  };
}

export function filterSites(sites, q) {
  const needle = String(q || '').trim().toUpperCase();
  const list = (sites || []).map(siteModel);
  return needle ? list.filter((s) => (s.code + ' ' + s.address + ' ' + s.fasName + ' ' + s.region).toUpperCase().includes(needle)) : list;
}

export function primaryVendorLine(pv, nowMs) {
  if (!pv || !pv.vendor) return '';
  const src = SOURCE_LABEL[pv.source] || pv.source || '';
  const age = pv.at ? ' \u00b7 updated ' + _ago(pv.at, nowMs) : '';
  const wr = pv.unitId ? ' (WR for ' + pv.unitId + ')' : '';
  const fleet = pv.source === 'fleet' && pv.n ? ' (' + pv.n + ' units)' : '';
  const out = 'Primary vendor: ' + pv.vendor + ' \u00b7 ' + src + fleet + age + wr;
  const areas = [];
  if (pv.byArea && pv.byArea.tires) areas.push('Tires \u2192 ' + pv.byArea.tires);
  if (pv.byArea && pv.byArea.tow) areas.push('Tow \u2192 ' + pv.byArea.tow);
  return { text: out, areas: areas.join(' \u00b7 ') };
}

export function siteCardHtml(raw, o) {
  const s = siteModel(raw);
  const opt = o || {};
  const pct = s.total ? Math.min(100, Math.round((s.down / s.total) * 100)) : 0;
  const pv = primaryVendorLine(s.primaryVendor, opt.now);
  const addr = s.address
    ? esc(s.address) + (s.how === 'address' ? ' <span class="cbs-warn">(address fallback)</span>' : '')
    : 'No address yet \u00b7 <button class="cbs-btn" data-action="' + (s.contactId ? 'edit-site' : 'add-site') + '">' + (s.contactId ? 'Edit' : 'Add address') + '</button>';
  return '<div class="cbs-card" data-code="' + esc(s.code) + '" data-id="' + esc(s.contactId || '') + '">' +
    '<div class="cbs-name">' + esc(s.code) + ' <span class="cbs-meta">' + (s.inLocator ? 'in the dealer locator' : 'not in the locator') + (s.fasName ? ' \u00b7 ' + esc(s.fasName) : '') + '</span></div>' +
    '<div class="cbs-meta">' + addr + '</div>' +
    '<div class="cbs-meta">' + esc(s.down) + ' down / ' + esc(s.total) + ' units</div>' +
    '<div class="cbs-bar"><span style="width:' + pct + '%"></span></div>' +
    '<div class="cbs-meta">Gate code: ' + (s.hasGate ? 'stored' : 'missing') + ' \u00b7 Keys: ' + (s.hasKeys ? 'stored' : 'missing') + '</div>' +
    (s.onsite.length ? '<div class="cbs-meta">On-site vendor: ' + s.onsite.map(esc).join(', ') + '</div>' : '') +
    (pv ? '<div class="cbs-meta cbs-primary">' + esc(pv.text) + '</div>' + (pv.areas ? '<div class="cbs-meta cbs-areas">' + esc(pv.areas) + '</div>' : '') : '') +
    '<div class="cbs-actions">' +
      '<button class="cbs-btn" data-action="find-dealers">Find dealers near here</button>' +
      (s.contactId && s.address ? '<button class="cbs-btn" data-action="edit-site">Edit</button>' : '') +
    '</div></div>';
}

/** The edit / add form. The values come from the contact itself (the operator's own data in their own app). */
export function siteFormHtml(code, contact) {
  const c = contact || {};
  const f = (k, label, extra) => '<input class="cbs-input" data-field="' + k + '" placeholder="' + esc(label) + '" value="' + esc(c[k] || '') + '"' + (extra || '') + ' />';
  return '<div class="cbs-form" data-code="' + esc(code) + '">' +
    '<div class="cbs-name">' + (contact ? 'Edit ' : 'Add address for ') + esc(code) + '</div>' +
    f('street', 'Street address') + f('city', 'City') + f('state', 'ST', ' maxlength="2"') + f('zip', 'ZIP') +
    f('gateCode', 'Gate code (optional)') + f('keyLocation', 'Key location (optional)') +
    '<div class="cbs-actions"><button class="cbs-btn" data-action="save-site">Save</button><button class="cbs-btn" data-action="cancel-site">Cancel</button></div>' +
  '</div>';
}

export function sitesHtml(model, o) {
  const opt = o || {};
  if (!model || model.ok === false) return '<div class="cbs-empty">Could not load the sites (' + esc((model && model.code) || 'no data') + ').</div>';
  const list = filterSites(model.sites, opt.query);
  const cards = list.length ? list.map((s) => (opt.editing === s.code ? siteFormHtml(s.code, opt.editContact) : siteCardHtml(s, opt))).join('') : '<div class="cbs-empty">No sites match.</div>';
  return '<div class="cbs"><div class="cbs-head"><input class="cbs-input" data-action="site-search" placeholder="Search sites" value="' + esc(opt.query || '') + '" />' +
    '<span class="cbs-meta">' + list.length + ' sites</span></div><div class="cbs-grid">' + cards + '</div></div>';
}
