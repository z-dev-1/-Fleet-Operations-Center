'use strict';
/**
 * ipc/dealers.js — Dealer IPC surface (Contact Book redesign, DESIGN 7).
 *
 * registerDealersHandlers(ctx, deps)
 *   deps.locator  injected locator (default: the lazy singleton)
 *   deps.handle   handle(channel, fn) registrar (default: ./_safe)
 *
 * Every handler validates its input at the boundary, returns {ok:false, code[, field]}
 * on failure and never throws. Extra keys are rejected (INVALID_INPUT). Logs carry
 * codes only, never dealer or address text.
 */

const SITE_RE = /^[A-Za-z0-9_-]{1,16}$/;

const bad = (field) => ({ ok: false, code: 'INVALID_INPUT', field });

function _isPlain(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

/** Returns the first key of `obj` that is not in `allowed`, or null. */
function _extraKey(obj, allowed) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) return k;
  return null;
}

// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/;

function _name(v) {
  return typeof v === 'string' && v.trim().length >= 1 && v.length <= 200 && !CTRL_RE.test(v);
}

function registerDealersHandlers(ctx, deps) {
  const d = deps || {};
  const locator = d.locator || require('../dealers/locator').getLocator();
  const handle = d.handle || require('./_safe').handle;
  const adapt = typeof d.adapt === 'function'
    ? d.adapt
    : (dl) => (typeof locator.toLegacy === 'function' ? locator.toLegacy(dl) : dl);

  handle('dealers:status', async (_e, input) => {
    if (input != null && (!_isPlain(input) || Object.keys(input).length)) return bad('input');
    return locator.status();
  });

  handle('dealers:refresh', async (_e, input) => {
    const o = input == null ? {} : input;
    if (!_isPlain(o)) return bad('input');
    const extra = _extraKey(o, ['force']);
    if (extra) return bad(extra);
    if (o.force !== undefined && typeof o.force !== 'boolean') return bad('force');
    return locator.ensureFresh({ force: o.force === true });
  });

  handle('dealers:search', async (_e, query) => locator.listForOrigin(query));

  // Sites model: fleet domiciles merged with domicile contacts (no gate code or key values).
  handle('dealers:sites', async (_e, input) => {
    if (input != null && (!_isPlain(input) || Object.keys(input).length)) return bad('input');
    return locator.sitesModel();
  });

  // Down units for the unit picker (no VIN beyond the last 6, no gate code or keys).
  handle('dealers:units', async (_e, input) => {
    if (input != null && (!_isPlain(input) || Object.keys(input).length)) return bad('input');
    return { ok: true, units: locator.downUnits() };
  });

  handle('dealers:by-name', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['name', 'siteCode']);
    if (extra) return bad(extra);
    if (!_name(input.name)) return bad('name');
    if (input.siteCode !== undefined && (typeof input.siteCode !== 'string' || !SITE_RE.test(input.siteCode))) return bad('siteCode');
    const meta = await locator.ensureFresh();
    if (!meta || meta.ok === false) return { ok: false, code: 'NO_DATA' };
    const r = locator.dealerByName(input.name, { siteCode: input.siteCode });
    return { ok: true, dealer: r.dealer ? adapt(r.dealer, { siteCode: input.siteCode }) : null, ambiguous: r.ambiguous };
  });

  handle('dealers:legacy-vendors', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['siteCode', 'unitType']);
    if (extra) return bad(extra);
    if (typeof input.siteCode !== 'string' || !SITE_RE.test(input.siteCode)) return bad('siteCode');
    if (input.unitType !== undefined && !['tractor', 'trailer', 'hostler'].includes(input.unitType)) return bad('unitType');
    const meta = await locator.ensureFresh();
    if (!meta || meta.ok === false) return { ok: false, code: 'NO_DATA' };
    return { ok: true, vendors: locator.legacyVendors({ siteCode: input.siteCode, unitType: input.unitType }) };
  });

  handle('dealers:site-info', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['siteCode']);
    if (extra) return bad(extra);
    if (typeof input.siteCode !== 'string' || !SITE_RE.test(input.siteCode)) return bad('siteCode');
    const meta = await locator.ensureFresh();
    if (!meta || meta.ok === false) return { ok: false, code: 'NO_DATA' };
    return { ok: true, site: locator.siteInfo(input.siteCode), onsite: locator.onsiteVendor(input.siteCode) };
  });
}

module.exports = { registerDealersHandlers };
