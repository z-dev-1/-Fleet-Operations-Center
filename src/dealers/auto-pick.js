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
const { atDealer } = require('./at-dealer');

const KEY = 'dealerPickResults';
const CAP = 500;
const PICK_STALE = 'PICK_STALE';
const _noop = () => {};
const _loggedAtDealer = new Set();

/** The follow-up id of a board row (ollowup_id in the real rows, id in older fakes). */
function _fid(it) { return it && typeof it === 'object' ? String(it.followup_id || it.id || '') : ''; }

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
    const pickInput = {
      unit, origin: { lat: ro.origin.geo[0], lng: ro.origin.geo[1] }, candidates, open,
      openKnown: !!meta.countsAvailable, flags: flagsDoc.byKey || {}, exclude, settings, override,
    };
    // A dealer the vendor notes name wins like the user's pick when it passes the hard filters; otherwise the ticket is
    // needs-review with the reason and the autopilot alternative (TASK Addition 9). The user's own pick comes first.
    let namedByNotes = null;
    let namedFailed = null;
    const hint = !override && o.item && o.item.facts && typeof o.item.facts.namedDealerHint === 'string' ? o.item.facts.namedDealerHint : '';
    if (hint) {
      const nr = locator.dealerByName(hint);
      const nd = nr && nr.dealer;
      const cand = nd ? candidates.find((c) => c.key === nd.key) : null;
      if (cand) {
        const probe = pickDealer(Object.assign({}, pickInput, { candidates: [cand], override: null }));
        if (probe.key === cand.key) namedByNotes = { key: cand.key, name: cand.name };
        else {
          const why = (probe.removed || []).map((r) => r.why).find(Boolean) || 'it did not pass the dealer filters';
          const cngWhy = /CNG/.test(why) ? "isn't a CNG dealer (unit is " + (unit.fuel === 'cng' ? 'CNG' : 'fuel unknown, CNG required') + ')' : why;
          namedFailed = { name: cand.name, reason: 'Notes name ' + cand.name + ', but it ' + (/CNG/.test(why) ? cngWhy : 'was excluded: ' + cngWhy) };
        }
      }
    }
    const result = pickDealer(namedByNotes ? Object.assign({}, pickInput, { override: namedByNotes.key }) : pickInput);
    if (namedByNotes) {
      result.reason = String(result.reason || '').replace(/^your pick/, 'named in the vendor notes');
      result.notes = (result.notes || []).map((n) => (n === 'your pick (overrides autopilot)' ? 'dealer named in the vendor notes' : n));
    }
    if (namedFailed) {
      result.notes = (result.notes || []).concat(['autopilot alternative shown; ' + namedFailed.reason]);
      result.alternativeStatus = result.status;
      result.status = 'needs_review';
      result.reasonCode = 'NOTES_DEALER_FILTERED';
      result.reason = namedFailed.reason;
    }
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
          hours: dl.hours, franchise: dl.franchise, allMakes: dl.allMakes === true, routeShort: rt.short,
          route: { integrated: rt.integrated, method: rt.method, label: rt.label }, miles: result.miles, open: result.open, geo: dl.geo,
        };
      }
    }
    const sf = result.key ? (flagsDoc.byKey || {})[result.key] : null;
    const rated = !!(sf && Number.isInteger(Number(sf.stars)) && Number(sf.stars) >= 1 && Number(sf.stars) <= 5);
    return { ok: true, row, unit, fuel, origin: ro.origin, meta, result, snapshot, rated, namedByNotes, override: !namedByNotes && result.reasonCode === 'OVERRIDE' };
  }

  async function pickForUnit(input) {
    const unitId = input && input.unitId;
    const row = (d.fleetRows() || []).find((r) => r && String(r.equipmentId) === String(unitId));
    if (!row) return { ok: false, code: 'UNIT_NOT_FOUND' };
    const c = await _compute(row, {});
    if (!c.ok) return { ok: false, code: c.code };
    return { ok: true, status: c.result.status, dealer: c.snapshot, reason: c.result.reason, notes: c.result.notes, result: c.result };
  }

  function _record(c, fid, item, unitId) {
    return {
      followupId: fid,
      fingerprint: (item && item.fingerprint) || null,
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
      namedByNotes: c.namedByNotes,
      rated: c.rated,
      drivable: null,
      ticketOptions: { readyForPickup: null, drivable: null },
    };
  }

  async function _drivable(row) {
    if (d.ticketFacts && typeof d.ticketFacts.prepare === 'function') {
      try { return (await d.ticketFacts.prepare(row)).drivable; } catch (_) { return null; }
    }
    return null;
  }

  /** ensurePick({ap, item, force}): item = the follow-up board row {followup_id|id, unit_id, fingerprint, facts?}. */
  async function ensurePick(input) {
    const i = input || {};
    const item = i.item;
    if (!item || typeof item !== 'object' || !_fid(item)) return { ok: false, code: 'INVALID_INPUT' };
    const fid = _fid(item);
    const stored = getResult(fid);
    if (stored && !i.force && stored.fingerprint === (item.fingerprint || null)) return { ok: true, record: stored, reused: true };
    const unitId = item.unit_id || item.unit;
    const u = i.ap && typeof i.ap.unitRow === 'function' ? i.ap.unitRow(unitId) : null;
    if (!u || !u.ok) return { ok: false, code: (u && u.code) || 'UNIT_NOT_FOUND' };
    // A unit already at a dealer gets no ticket and no stored pick (DESIGN 9.1a).
    const ad = (d.atDealer || atDealer)(u.row);
    if (ad.atDealer) {
      if (!_loggedAtDealer.has(fid)) { _loggedAtDealer.add(fid); log.info('[auto-pick] at a dealer, no ticket: ' + ad.why); }
      return { ok: false, code: 'AT_DEALER', why: ad.why };
    }
    const c = await _compute(u.row, { item });
    if (!c.ok) return { ok: false, code: c.code };
    const record = _record(c, fid, item, unitId);
    record.drivable = await _drivable(u.row);
    const prior = stored && stored.ticketOptions ? stored.ticketOptions : null;
    if (prior && stored.fingerprint === record.fingerprint) record.ticketOptions = { readyForPickup: prior.readyForPickup === undefined ? null : prior.readyForPickup, drivable: prior.drivable === undefined ? null : prior.drivable };
    _store(record);
    return { ok: true, record, reused: false };
  }

  /** previewRecord({unitId}): the pick record for a unit, NOT stored (the Dealers tab ticket preview, transient mode). */
  async function previewRecord(input) {
    const unitId = input && input.unitId;
    const row = (d.fleetRows() || []).find((r) => r && String(r.equipmentId) === String(unitId));
    if (!row) return { ok: false, code: 'UNIT_NOT_FOUND' };
    const ad = (d.atDealer || atDealer)(row);
    if (ad.atDealer) return { ok: false, code: 'AT_DEALER', why: ad.why };
    const c = await _compute(row, {});
    if (!c.ok) return { ok: false, code: c.code };
    const record = _record(c, 'transient:' + String(unitId), null, unitId);
    record.drivable = await _drivable(row);
    return { ok: true, record, row };
  }
  const recompute = (input) => ensurePick(Object.assign({}, input, { force: true }));

  /** Pick rows for the pending/shadow mcsBuddyEscalation items that have no stored result (cap 10, errors swallowed). */
  async function prepareForItems(ap, items, opts) {
    const cap = (opts && opts.cap) || 10;
    let n = 0;
    for (const it of Array.isArray(items) ? items : []) {
      if (n >= cap) break;
      if (!it || it.action !== 'mcsBuddyEscalation' || (it.status !== 'pending' && it.status !== 'shadow')) continue;
      const s = getResult(_fid(it));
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

  /** Per-ticket options on the stored record (9.6): readyForPickup boolean|null, drivable 'Yes'|'No'|'Unknown'|null. Never recomputes the pick. */
  function setTicketOption(input) {
    const i = input || {};
    const rec = getResult(i.followupId);
    if (!rec) return { ok: false, code: 'NOT_FOUND' };
    const opts = Object.assign({ readyForPickup: null, drivable: null }, rec.ticketOptions || {});
    if (i.readyForPickup !== undefined) opts.readyForPickup = i.readyForPickup;
    if (i.drivable !== undefined) opts.drivable = i.drivable;
    rec.ticketOptions = opts;
    _store(rec);
    return { ok: true, record: rec };
  }

  return { ensurePick, recompute, previewRecord, pickForUnit, getResult, isStale, prepareForItems, setOverride, clearOverride, setTicketOption, PICK_STALE };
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
    ticketFacts: require('./ticket-facts').getTicketFacts(),
    journeyKeyOf: require('../autopilot/offsite-followup').journeyKeyOf,
    fleetRows: () => { const f = store.load('fleetData', null); return f && Array.isArray(f.rows) ? f.rows : []; },
    logger: logger || undefined,
  });
  locator.pickForUnit = (o) => _singleton.pickForUnit(o);
  return _singleton;
}

module.exports = { createAutoPick, getAutoPick, PICK_STALE, KEY };
