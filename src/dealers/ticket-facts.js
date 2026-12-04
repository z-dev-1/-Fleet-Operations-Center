'use strict';
/**
 * dealers/ticket-facts.js — assembles the ticket facts `tf` for src/dealers/ticket.js buildTicket (DESIGN 9.1, 9.2) from the
 * follow-up item facts, the fleet row, the STORED pick record, the domicile contact and the covering carrier contact.
 *
 *   createTicketFacts(deps) -> { prepare(row), build({record, item, row}) , ticketFor(input), readyForPickupOf }
 *   readyForPickupOf({location, options}) -> 'Yes' | 'No'     the only function that decides "Ready for pickup?" (TASK v4.7)
 *
 * build and ticketFor are synchronous and never fetch (preview and send read the same stored record). The only network input
 * is the open DVIR, fetched by prepare(row) inside ensurePick (one read-only call per pick, 10-minute in-memory cache per unit).
 * Gate codes, key locations and the partner phone are read here and nowhere else (DESIGN 9.7); an off-site unit never reads the
 * domicile address, gate code or keys.
 *
 * deps: { locator, contacts() -> [], getOpenDvirs(unitOrAaid), geocodeOf(cell) -> {city,state,at}|null, parseNotes(row) -> [{text,at}],
 *         siteGeoOf(site) -> {lat,lng}|null, distanceMi, now, logger }
 */
const { buildTicket, pickLine } = require('./ticket');
const { drivableOf, drivableLabel } = require('./drivable');
const { locateUnit, cleanAddress } = require('./unit-location');
const { partnerContactFor, formatPhone } = require('./partner-contact');
const { routeOf } = require('./route');
const DT = require('../autopilot/dealer-trigger');

const DVIR_TTL_MS = 10 * 60 * 1000;
const GEOCODE_TTL_MS = 30 * 24 * 3600 * 1000;
const _noop = () => {};

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _md(ms) { if (!Number.isFinite(ms)) return ''; const d = new Date(ms); return String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0'); }

/** 'Yes' when the unit is in its yard, 'No' off-site; a per-ticket boolean override wins. */
function readyForPickupOf(x) {
  const o = _isObj(x) ? x : {};
  const opt = _isObj(o.options) ? o.options : {};
  if (opt.readyForPickup === true) return 'Yes';
  if (opt.readyForPickup === false) return 'No';
  return _isObj(o.location) && o.location.kind === 'offsite' ? 'No' : 'Yes';
}

const FUEL_LABEL = { cng: 'CNG', diesel: 'Diesel', ev: 'EV' };

function createTicketFacts(deps) {
  const d = deps || {};
  const now = d.now || Date.now;
  const log = d.logger || { info: _noop, warn: _noop, debug: _noop };
  const dvirCache = new Map();

  function _notes(row) {
    try { return typeof d.parseNotes === 'function' ? d.parseNotes(row) : []; } catch (_) { return []; }
  }

  /** The one network call: the open DVIR for the unit, cached 10 minutes. Failures fall through (code only). */
  async function prepare(row) {
    const r = _isObj(row) ? row : {};
    const unit = _s(r.equipmentId);
    let dvir = null;
    const hit = dvirCache.get(unit);
    if (hit && now() - hit.at < DVIR_TTL_MS) dvir = hit.dvir;
    else if (typeof d.getOpenDvirs === 'function' && unit) {
      try {
        const res = await d.getOpenDvirs(_s(r.assetId || r.aaid) || unit);
        dvir = res && res.ok !== false && Array.isArray(res.open) ? { ok: true, open: res.open.map((i) => ({ condition: _s(i && i.condition) })) } : null;
        if (!dvir) log.warn('[ticket-facts] dvir unavailable: ' + _s(res && res.error).slice(0, 40));
      } catch (e) { log.warn('[ticket-facts] dvir failed: ' + _s(e && e.code).slice(0, 40)); dvir = null; }
      dvirCache.set(unit, { at: now(), dvir });
    }
    const dr = drivableOf({ dvir, row: r, notes: _notes(r), now: now() });
    return { drivable: { value: dr.value, source: dr.source, at: dr.at } };
  }

  function _locator() { return d.locator || null; }
  function _snapshotDealer(record) {
    const snap = record && record.dealerSnapshot;
    if (!snap || !_s(snap.name)) return null;
    let extra = {};
    const loc = _locator();
    if (loc && (snap.hours === undefined || snap.franchise === undefined)) {
      try {
        const view = loc.peek();
        const dl = view && view.dealers.find((x) => x.key === snap.key);
        if (dl) extra = { hours: dl.hours, franchise: dl.franchise, allMakes: dl.allMakes, routeShort: routeOf(dl).short };
      } catch (_) { extra = {}; }
    }
    const m = Object.assign({}, extra, snap);
    const pref = _s(m.pref).trim();
    return {
      name: m.name, pref: /^\d+$/.test(pref) && pref !== '0' ? '#' + pref : (pref === 'C' || pref === 'S' ? pref : ''),
      open: Number.isInteger(m.open) ? m.open : null, address: m.address, city: m.city, state: m.state, phone: m.phone, hours: m.hours,
      poc: m.poc, tags: m.tags, franchise: m.franchise, allMakes: m.allMakes === true,
      integrated: !!(m.route && m.route.integrated), routeShort: m.routeShort || (m.route && m.route.short) || '',
    };
  }

  function _domicileContact(site) {
    const U = _s(site).trim().toUpperCase();
    if (!U) return null;
    let list = [];
    try { list = d.contacts() || []; } catch (_) { list = []; }
    return list.find((c) => c && c.type === 'domicile' && _s(c.name).trim().toUpperCase() === U) || null;
  }
  function _contactAddress(c) {
    if (!c) return '';
    const s = (v) => _s(v).trim();
    return [s(c.street), s(c.city), (s(c.state) + ' ' + s(c.zip)).trim()].filter(Boolean).join(', ');
  }

  function _locate(row, site) {
    let siteGeo = null;
    try { siteGeo = typeof d.siteGeoOf === 'function' ? d.siteGeoOf(site) : null; } catch (_) { siteGeo = null; }
    const loc = locateUnit(row, { siteGeo, distanceMi: d.distanceMi });
    return loc;
  }

  function build(input) {
    const i = _isObj(input) ? input : {};
    const row = _isObj(i.row) ? i.row : {};
    const item = _isObj(i.item) ? i.item : {};
    const record = _isObj(i.record) ? i.record : null;
    const facts = _isObj(item.facts) ? item.facts : {};
    const options = record && _isObj(record.ticketOptions) ? record.ticketOptions : {};
    const site = (_s(facts.domicile) || _s(row.domicileSite)).trim().toUpperCase();
    const fv = record && record.fuel ? _s(record.fuel.value).toLowerCase() : '';

    // The ticket's WR is the one that carries the trigger, never an unrelated PLANNED PM WR (9b).
    const tw = DT.ticketWrOf(row, _isObj(row.journey) ? row.journey : null, { wrId: _s(facts.wrId).trim() });
    const sameWr = !tw.wrId || tw.wrId === _s(row.workRequestId).trim();
    const member = tw.member;
    const summary = (!sameWr && member && _s(member.issueDetails).trim())
      ? _s(member.issueDetails)
      : (_s(row.issueSummary) || _s(row.issueDetails) || [_s(row.level1), _s(row.level2)].filter(Boolean).join(' / ') || _s(row.lifecycleReason));
    const quote = _s(facts.quote).trim() ? _s(facts.quote) : '';
    const trigger = _s(facts.trigger) || (Array.isArray(facts.signals) && facts.signals.length ? 'out_of_scope' : '');

    const loc = _locate(row, site);
    const location = { kind: loc.kind, geofence: loc.geofence || site, address: '', city: '', gps: loc.gps, name: loc.geofence };
    let gate = ''; let keys = '';
    if (loc.kind === 'offsite') {
      // Never the domicile address, gate code or keys for an off-site unit (TASK safety rule).
      location.geofence = '';
      if (loc.gps) {
        try {
          const cell = loc.gps.lat.toFixed(3) + ',' + loc.gps.lng.toFixed(3);
          const g = typeof d.geocodeOf === 'function' ? d.geocodeOf(cell) : null;
          if (g && Number.isFinite(g.at) && now() - g.at <= GEOCODE_TTL_MS) location.city = [_s(g.city), _s(g.state)].filter(Boolean).join(', ');
        } catch (_) { /* no city */ }
      }
    } else {
      const dom = _domicileContact(site);
      let addr = '';
      try { const info = _locator() ? _locator().siteInfo(site) : null; addr = info && info.address ? _s(info.address) : ''; } catch (_) { addr = ''; }
      if (!cleanAddress(addr)) addr = _contactAddress(dom);
      location.address = cleanAddress(addr);
      gate = dom ? _s(dom.gateCode) : '';
      keys = dom ? _s(dom.keyLocation) : '';
    }

    const pc = partnerContactFor({ operator: _s(row.operator), domicileSite: site }, (() => { try { return d.contacts() || []; } catch (_) { return []; } })());
    const phone = pc.tel ? formatPhone(pc.tel) : '';
    const pname = pc.text === '[none on file]' ? '' : (phone && pc.text.endsWith(phone) ? pc.text.slice(0, pc.text.length - phone.length - 3) : pc.text);

    const dr = options.drivable || (record && record.drivable) || drivableOf({ dvir: null, row, notes: _notes(row), now: now() });
    const dealer = _snapshotDealer(record);
    let reviewReason = '';
    if (!dealer) reviewReason = !record ? 'dealer data unavailable' : (_s(record.result && record.result.reason).replace(/^needs review:\s*/i, '') || 'choose the dealer');
    const trigDate = _md(Number.isFinite(facts.outOfScopeAt) ? facts.outOfScopeAt : NaN);

    return {
      unit: _s(row.equipmentId || facts.unit || item.unit_id), site, vin: _s(row.vin),
      fuel: FUEL_LABEL[fv] || 'fuel unknown', make: _s(row.manufacturer || row.make), bodyType: _s(row.bodyType || row.assetType),
      issue: { summary, quote, vendor: _s(facts.vendor || tw.vendor), codes: null },
      wo: { vendor: _s(facts.vendor || tw.vendor || row.vendor), ro: _s(facts.ro || tw.ro || (sameWr ? row.vendorWorkOrderId : '')), wrId: _s(tw.wrId || row.workRequestId), trigger, triggerDate: trigDate },
      rgUrl: _s(row.offsiteShopEventUrl).trim() || _s(row.savedOffsiteUrl).trim(),
      serviceUrl: _s(facts.serviceUrl) || _s(tw.serviceUrl) || _s(row.serviceUrl),
      down: { duration: _s(row.workDuration), reason: _s(row.lifecycleReason) },
      drivableLabel: drivableLabel(options.drivable ? null : dr, options.drivable || null),
      ready: readyForPickupOf({ location, options }),
      dealer, reviewReason, loc: location, gate, keys,
      partner: { scac: _s(row.operator), name: pname, phone, tel: pc.tel },
      pick: record,
    };
  }

  function ticketFor(input) {
    const tf = build(input);
    const t = buildTicket(tf);
    return { tf, ticket: t };
  }

  return { prepare, build, ticketFor, readyForPickupOf, pickLine };
}

let _singleton = null;
function getTicketFacts() {
  if (_singleton) return _singleton;
  const store = require('../store');
  let logger = null;
  try { logger = require('../utils/logger')('ticket-facts'); } catch (_) { logger = null; }
  _singleton = createTicketFacts({
    locator: require('./locator').getLocator(),
    contacts: () => { try { return store.load('contacts', []) || []; } catch (_) { return []; } },
    getOpenDvirs: (u) => require('../scrapers/aap_lifecycle_api').getOpenDvirs(u),
    geocodeOf: (cell) => { try { return require('../repair-timeline/store').getGeocode(cell); } catch (_) { return null; } },
    parseNotes: (row) => require('../autopilot/fu-ledger').parseNotes(row),
    siteGeoOf: (site) => {
      try {
        const info = require('./locator').getLocator().siteInfo(site);
        return info && Array.isArray(info.geo) ? { lat: info.geo[0], lng: info.geo[1] } : null;
      } catch (_) { return null; }
    },
    logger: logger || undefined,
  });
  return _singleton;
}

module.exports = { createTicketFacts, getTicketFacts, readyForPickupOf, DVIR_TTL_MS };
