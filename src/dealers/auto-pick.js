'use strict';
/**
 * dealers/auto-pick.js — main-side service around the PURE rule (DESIGN 5.1).
 *
 * Gathers and injects the data (locator candidates, merged open-unit counts, the user's flags and
 * settings, fuel, the site primary vendor, the per-journey override), runs `pickDealer`, and stores
 * the result once per follow-up in `dealerPickResults` so the preview and the send always show the
 * same dealer.
 *
 *   ensurePick({ap, item, force}) -> {ok, record, reused} | {ok:false, code}
 *   recompute({ap, item})         -> same, forced
 *   pickForUnit({unitId})         -> live pick (not stored)
 *   getResult(followupId), isStale(record), prepareForItems(ap, items)
 *   setOverride({unitId, dealerName}) / clearOverride({unitId})
 *
 * deps: {locator, flags (flags-store), store, now, fleetRows(), siteVendors, vinFuel, journeyKeyOf, logger}
 */
const { pickDealer } = require('../autopilot/dealer-pick');
const { sameVendor, routeOf } = require('./route');

const KEY = 'dealerPickResults';
const CAP = 500;
const PICK_STALE = 'PICK_STALE';
const _noop = () => {};

function createAutoPick(deps) {
  const d = deps;
  const now = d.now || Date.now;
  const log = d.logger || { info: _noop, warn: _noop, error: _noop, debug: _noop };
  const locator = d.locator;

  function _doc() {
    let doc = null;
    try { doc = d.store.load(KEY, null); } catch (_) { doc = null; }
    if (!doc || doc.version !== 1 || !doc.byFollowup || typeof doc.byFollowup !== 'object') doc = { version: 1, byFollowup: {} };
    return doc;
  }

  function _store(record) {
    const doc = _doc();
    doc.byFollowup[record.followupId] = record;
    const ids = Object.keys(doc.byFollowup);
    if (ids.length > CAP) {
      ids.sort((a, b) => (doc.byFollowup[a].computedAt || 0) - (doc.byFollowup[b].computedAt || 0));
      for (const id of ids.slice(0, ids.length - CAP)) delete doc.byFollowup[id];
    }
    d.store.save(KEY, doc);
  }

  function getResult(followupId) {
    const r = _doc().byFollowup[followupId];
    return r || null;
  }

  function isStale(record) {
    if (!record || !Number.isFinite(record.computedAt)) return true;
    const s = d.flags.getSettings();
    return now() - record.computedAt > s.pickMaxAgeMin * 60000;
  }

  function _fuelOf(row) {
    const f = d.vinFuel ? d.vinFuel.resolve(row) : { value: 'unknown', source: '' };
    return { value: f.value === 'ev' ? 'unknown' : f.value, source: f.source, raw: f.value };
  }

  function _journeyKey(row) {
    try {
      const k = d.journeyKeyOf ? d.journeyKeyOf(row) : '';
      return k || String((row && row.workRequestId) || '');
    } catch (_) { return String((row && row.workRequestId) || ''); }
  }

  /** Gather inputs and run the pure rule for one unit row. Never stores. */
  async function _compute(row, opts) {
    const o = opts || {};
    const unitId = String(row.equipmentId || '');
    const meta = await locator.ensureFresh();
    if (!meta || meta.ok === false) return { ok: false, code: 'NO_DATA' };
    const ro = await locator.resolveOrigin({ mode: 'unit', unitId });
    if (!ro.ok) return { ok: false, code: ro.code || 'NO_ORIGIN' };
    if (!ro.origin.geo) return { ok: false, code: 'NO_ORIGIN', origin: ro.origin };
    const fuel = _fuelOf(row);
    const unit = { id: unitId, make: ro.unit ? ro.unit.make : String(row.manufacturer || row.make || '').toUpperCase(), type: ro.unit ? ro.unit.type : 'tractor', fuel: fuel.value };
    const candidates = locator.candidatesForPick(ro.origin);
    const open = {};
    for (const c of candidates) {
      const n = locator.openUnits(c.name);
      if (Number.isInteger(n)) open[c.key] = n;
    }
    const flagsDoc = d.flags.getFlags();
    const site = String(row.domicileSite || '').toUpperCase();
    let primary = null;
    try { primary = d.siteVendors ? d.siteVendors.primaryFor(site) : null; } catch (_) { primary = null; }
    const rejecting = (o.item && o.item.facts && o.item.facts.vendor) || row.vendor || '';
    const exclude = [];
    for (const c of candidates) {
      if ((primary && sameVendor(primary.vendor, c.name)) || (rejecting && sameVendor(rejecting, c.name))) exclude.push(c.key);
    }
    const override = d.flags.getOverride(unitId, _journeyKey(row));
    const settings = d.flags.getSettings();
    const result = pickDealer({
      unit, origin: { lat: ro.origin.geo[0], lng: ro.origin.geo[1] }, candidates, open,
      openKnown: !!meta.countsAvailable, flags: flagsDoc.byKey || {}, exclude, settings, override,
    });
    if (meta.offline && meta.fetchedAt) result.notes.push('dealer data is an offline copy from ' + meta.fetchedAt);
    let snapshot = null;
    if (result.key) {
      const dl = locator.peek().dealers.find((x) => x.key === result.key);
      if (dl) {
        const rt = routeOf(dl);
        const pref = candidates.find((x) => x.key === dl.key);
        snapshot = {
          key: dl.key, name: dl.name, address: dl.address, city: dl.city, state: dl.state, phone: dl.phone, poc: dl.poc,
          tags: dl.tags, unitTypes: dl.unitTypes, pref: pref ? pref.pref : null,
          route: { integrated: rt.integrated, method: rt.method, label: rt.label }, miles: result.miles, open: result.open, geo: dl.geo,
        };
      }
    }
    return { ok: true, row, unit, fuel, origin: ro.origin, meta, result, snapshot, override: result.reasonCode === 'OVERRIDE' };
  }

  async function pickForUnit(input) {
    const unitId = input && input.unitId;
    const row = (d.fleetRows() || []).find((r) => r && String(r.equipmentId) === String(unitId));
    if (!row) return { ok: false, code: 'UNIT_NOT_FOUND' };
    const c = await _compute(row, {});
    if (!c.ok) return { ok: false, code: c.code };
    return { ok: true, status: c.result.status, dealer: c.snapshot, reason: c.result.reason, notes: c.result.notes, result: c.result };
  }

  /** ensurePick({ap, item, force}): item = the follow-up board row {id, unit_id, fingerprint, facts?}. */
  async function ensurePick(input) {
    const i = input || {};
    const item = i.item;
    if (!item || typeof item !== 'object' || !item.id) return { ok: false, code: 'INVALID_INPUT' };
    const stored = getResult(item.id);
    if (stored && !i.force && stored.fingerprint === (item.fingerprint || null)) return { ok: true, record: stored, reused: true };
    const unitId = item.unit_id || item.unit;
    const u = i.ap && typeof i.ap.unitRow === 'function' ? i.ap.unitRow(unitId) : null;
    if (!u || !u.ok) return { ok: false, code: (u && u.code) || 'UNIT_NOT_FOUND' };
    const c = await _compute(u.row, { item });
    if (!c.ok) return { ok: false, code: c.code };
    const record = {
      followupId: item.id,
      fingerprint: item.fingerprint || null,
      unit: String(unitId),
      computedAt: now(),
      locatorUpdated: c.meta.dealersUpdated || null,
      countsUpdated: c.meta.countsUpdated || null,
      offline: !!c.meta.offline,
      origin: { kind: c.origin.kind, label: c.origin.label },
      fuel: { value: c.fuel.raw, source: c.fuel.source },
      dealerSnapshot: c.snapshot,
      result: {
        status: c.result.status, reasonCode: c.result.reasonCode, reason: c.result.reason, notes: c.result.notes,
        steps: c.result.steps, skipped: c.result.skipped, decidedBy: c.result.decidedBy, tieBreak: c.result.tieBreak,
        tiedWith: c.result.tiedWith, stars: c.result.stars, swappedFrom: c.result.swappedFrom,
        usedLastResort: c.result.usedLastResort, fallbackNearest: c.result.fallbackNearest,
      },
      override: c.override,
      drivable: null,
      ticketOptions: { readyForPickup: null, drivable: null },
    };
    _store(record);
    return { ok: true, record, reused: false };
  }

  const recompute = (input) => ensurePick(Object.assign({}, input, { force: true }));

  /** Pick rows for the pending/shadow mcsBuddyEscalation items that have no stored result (cap 10, errors swallowed). */
  async function prepareForItems(ap, items, opts) {
    const cap = (opts && opts.cap) || 10;
    let n = 0;
    for (const it of Array.isArray(items) ? items : []) {
      if (n >= cap) break;
      if (!it || it.action !== 'mcsBuddyEscalation' || (it.status !== 'pending' && it.status !== 'shadow')) continue;
      const s = getResult(it.id);
      if (s && s.fingerprint === (it.fingerprint || null)) continue;
      n++;
      try { await ensurePick({ ap, item: it }); } catch (e) { log.warn('[auto-pick] row skipped: ' + (e && e.code || 'ERR')); }
    }
    return { prepared: n };
  }

  /** Validate and store the per-journey override (5.6). */
  async function setOverride(input) {
    const i = input || {};
    const row = (d.fleetRows() || []).find((r) => r && String(r.equipmentId) === String(i.unitId));
    if (!row) return { ok: false, code: 'UNIT_NOT_FOUND' };
    await locator.ensureFresh();
    const r = locator.dealerByName(String(i.dealerName || ''));
    if (!r.dealer) return { ok: false, code: r.ambiguous.length ? 'AMBIGUOUS' : 'DEALER_NOT_LISTED', ambiguous: r.ambiguous };
    const dl = r.dealer;
    const flag = d.flags.getFlags().byKey[dl.key] || {};
    if (flag.on === false || flag.st === 'dnu' || dl.rating === '0' || dl.onsiteOnly) return { ok: false, code: 'DEALER_NOT_ALLOWED' };
    const fuel = _fuelOf(row).value;
    if (fuel !== 'diesel' && !dl.tags.includes('cng')) return { ok: false, code: 'NOT_CNG_DEALER' };
    const res = d.flags.setOverride({ unitId: String(row.equipmentId), dealerKey: dl.key, name: dl.name, journeyKey: _journeyKey(row) });
    return res.ok ? { ok: true, dealer: dl.name } : res;
  }

  function clearOverride(input) {
    const id = input && input.unitId;
    if (typeof id !== 'string' || !id) return { ok: false, code: 'INVALID_INPUT', field: 'unitId' };
    return d.flags.clearOverride(id);
  }

  return { ensurePick, recompute, pickForUnit, getResult, isStale, prepareForItems, setOverride, clearOverride, PICK_STALE };
}

let _singleton = null;
function getAutoPick() {
  if (_singleton) return _singleton;
  const store = require('../store');
  const locatorMod = require('./locator');
  const locator = locatorMod.getLocator();
  let logger = null;
  try { logger = require('../utils/logger')('auto-pick'); } catch (_) { logger = null; }
  _singleton = createAutoPick({
    store,
    locator,
    flags: require('./flags-store').createFlagsStore({ store }),
    siteVendors: require('./site-vendors').getSiteVendors(),
    vinFuel: require('./vin-fuel').getVinFuel(),
    journeyKeyOf: require('../autopilot/offsite-followup').journeyKeyOf,
    fleetRows: () => { const f = store.load('fleetData', null); return f && Array.isArray(f.rows) ? f.rows : []; },
    logger: logger || undefined,
  });
  locator.pickForUnit = (o) => _singleton.pickForUnit(o);
  return _singleton;
}

module.exports = { createAutoPick, getAutoPick, PICK_STALE, KEY };
