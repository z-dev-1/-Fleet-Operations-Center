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

  // Lazy: the pick services are built on first use (registration stays cheap and test-injectable).
  const flagsStore = () => d.flags || (d._flags = d._flags || require('../dealers/flags-store').createFlagsStore({ store: require('../store') }));
  const autoPick = () => d.autoPick || require('../dealers/auto-pick').getAutoPick();
  const apFacade = () => d.ap || require('../autopilot');
  const _id = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= (max || 64) && /^[A-Za-z0-9_:.-]+$/.test(v);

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

  // ── Slice 7: flags, settings, overrides, stored picks ────────────────────────────────────
  handle('dealers:set-flag', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['name', 'on', 'st', 'stars', 'note']);
    if (extra) return bad(extra);
    if (!_name(input.name)) return bad('name');
    const patch = {};
    for (const k of ['on', 'st', 'stars', 'note']) if (input[k] !== undefined) patch[k] = input[k];
    const meta = await locator.ensureFresh();
    if (!meta || meta.ok === false) return { ok: false, code: 'NO_DATA' };
    const r = locator.dealerByName(input.name);
    if (!r.dealer) return { ok: false, code: r.ambiguous.length ? 'AMBIGUOUS' : 'DEALER_NOT_LISTED', ambiguous: r.ambiguous };
    return flagsStore().setFlag(Object.assign({ key: r.dealer.key, name: r.dealer.name }, patch));
  });

  handle('dealers:get-flags', async (_e, input) => {
    if (input != null && (!_isPlain(input) || Object.keys(input).length)) return bad('input');
    const doc = flagsStore().getFlags();
    const snap = locator.peek();
    const known = new Set(snap ? snap.dealers.map((x) => x.key) : []);
    const flags = {};
    const orphans = [];
    for (const [k, f] of Object.entries(doc.byKey)) {
      flags[k] = f;
      if (snap && !known.has(k)) orphans.push({ key: k, name: f.name || k });
    }
    return { ok: true, flags, orphans };
  });

  handle('dealers:get-settings', async (_e, input) => {
    if (input != null && (!_isPlain(input) || Object.keys(input).length)) return bad('input');
    return { ok: true, settings: flagsStore().getSettings() };
  });

  handle('dealers:save-settings', async (_e, input) => flagsStore().saveSettings(input));

  handle('dealers:pick-for-unit', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['unitId']);
    if (extra) return bad(extra);
    if (typeof input.unitId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(input.unitId)) return bad('unitId');
    return autoPick().pickForUnit({ unitId: input.unitId });
  });

  handle('dealers:pick-result', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['followupId']);
    if (extra) return bad(extra);
    if (!_id(input.followupId)) return bad('followupId');
    const rec = autoPick().getResult(input.followupId);
    if (!rec) return { ok: false, code: 'NOT_COMPUTED' };
    return { ok: true, record: rec, stale: autoPick().isStale(rec) };
  });

  handle('dealers:recompute-pick', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['followupId']);
    if (extra) return bad(extra);
    if (!_id(input.followupId)) return bad('followupId');
    const ap = apFacade();
    const board = ap.followUpBoard();
    const item = board && board.ok !== false && Array.isArray(board.items) ? board.items.find((x) => x && (x.followup_id === input.followupId || x.id === input.followupId)) : null;
    if (!item) return { ok: false, code: 'NOT_FOUND' };
    return autoPick().recompute({ ap, item });
  });

  handle('dealers:set-pick', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['unitId', 'dealerName']);
    if (extra) return bad(extra);
    if (typeof input.unitId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(input.unitId)) return bad('unitId');
    if (!_name(input.dealerName)) return bad('dealerName');
    return autoPick().setOverride({ unitId: input.unitId, dealerName: input.dealerName });
  });

  handle('dealers:clear-pick', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['unitId']);
    if (extra) return bad(extra);
    if (typeof input.unitId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(input.unitId)) return bad('unitId');
    return autoPick().clearOverride({ unitId: input.unitId });
  });

  // ── Slice 16: the DEALER WO REQUEST ticket (DESIGN 9, 9.6) ───────────────────────────────
  const assist = () => d.assist || require('../scrapers/followup_assist');

  // Preview = the same builder as the send. {followupId} reads the stored pick; {unitId} is a transient pick (not stored).
  handle('dealers:ticket-preview', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['followupId', 'unitId']);
    if (extra) return bad(extra);
    const hasF = input.followupId !== undefined;
    const hasU = input.unitId !== undefined;
    if (hasF === hasU) return bad('input');
    if (hasF && !_id(input.followupId)) return bad('followupId');
    if (hasU && (typeof input.unitId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(input.unitId))) return bad('unitId');
    // Known limit: the unitId (transient) path returns no followupId, so the UI shows no Recompute button for a stale pick
    // there; Recompute is offered on the followupId path (a ticket already on the board).
    return assist().previewMcsTicket(apFacade(), hasF ? { followupId: input.followupId } : { unitId: input.unitId }, d.assistDeps);
  });

  // Per-ticket options on the stored record: Ready for pickup (boolean) and Drivable (Yes | No | Unknown). Never recomputes the pick.
  handle('dealers:set-ticket-option', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    const extra = _extraKey(input, ['followupId', 'readyForPickup', 'drivable']);
    if (extra) return bad(extra);
    if (!_id(input.followupId)) return bad('followupId');
    if (input.readyForPickup === undefined && input.drivable === undefined) return bad('input');
    if (input.readyForPickup !== undefined && typeof input.readyForPickup !== 'boolean') return bad('readyForPickup');
    if (input.drivable !== undefined && !['Yes', 'No', 'Unknown'].includes(input.drivable)) return bad('drivable');
    const ap = apFacade();
    if (!autoPick().getResult(input.followupId)) return { ok: false, code: 'NOT_FOUND' };
    const b = ap.followUpBoard();
    const rows = b && b.ok !== false ? [].concat(Array.isArray(b.items) ? b.items : [], Array.isArray(b.recent) ? b.recent : []) : [];
    const row = rows.find((x) => x && (x.followup_id === input.followupId || x.id === input.followupId));
    if (row && row.status === 'sent_dm') return { ok: false, code: 'ALREADY_SENT' };
    const patch = { followupId: input.followupId };
    if (input.readyForPickup !== undefined) patch.readyForPickup = input.readyForPickup;
    if (input.drivable !== undefined) patch.drivable = input.drivable;
    const r = autoPick().setTicketOption(patch);
    if (!r.ok) return r;
    return assist().previewMcsTicket(ap, { followupId: input.followupId }, d.assistDeps);
  });
}

module.exports = { registerDealersHandlers };
