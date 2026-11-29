'use strict';
/**
 * src/aperia/fleet-scope.js — which Aperia units are "the user's units": the fleet rows (live
 * ctx.lastData.rows, else the stored fleetData rows), keyed by normUnit(equipmentId).
 *
 *   fleetRows(ctx, deps?)    -> the fleet row array (live, else stored; deps.store test seam)
 *   fleetUnitSet(ctx, deps?) -> Set of normUnit(row.equipmentId)  (deps.store test seam)
 *   fromRows(rows)           -> the same Set from an explicit row array
 *   inScope(set, fleetVehicleId) -> boolean (normUnit(fleetVehicleId) in set)
 *   scopeFromRows(rows)      -> the server-side search scope (domiciles + non-AZNG operator groups)
 *   normCode(v)              -> upper-case, whitespace / '-' / '_' removed (domicile, operator, account and
 *                               group names are compared this way)
 *
 * Pure reads; never throws (any failure -> empty Set / false / empty scope).
 */
const { normUnit } = require('../dtna/join');

function fromRows(rows) {
  const out = new Set();
  try {
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || typeof r !== 'object') continue;
      const k = normUnit(r.equipmentId);
      if (k) out.add(k);
    }
  } catch (_) { return new Set(); }
  return out;
}

function fleetRows(ctx, deps) {
  try {
    const live = ctx && ctx.lastData && Array.isArray(ctx.lastData.rows) ? ctx.lastData.rows : [];
    if (live.length) return live;
    const store = (deps && deps.store) || require('../store');
    const fd = store.load('fleetData', {}) || {};
    return Array.isArray(fd.rows) ? fd.rows : [];
  } catch (_) { return []; }
}

function fleetUnitSet(ctx, deps) {
  return fromRows(fleetRows(ctx, deps));
}

function inScope(set, fleetVehicleId) {
  try {
    if (!(set instanceof Set) || !set.size) return false;
    const k = normUnit(fleetVehicleId);
    return !!k && set.has(k);
  } catch (_) { return false; }
}

function normCode(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return String(v).toUpperCase().replace(/[\s_-]+/g, '');
}

// AZNG = Amazon / no carrier: those units are covered by their domicile's account search.
const NO_CARRIER = 'AZNG';

/**
 * scopeFromRows(rows) -> {
 *   domiciles: Map(domicile -> { units, operators:[...], groups:[...], domicileOnlyUnits }),
 *   groups: [{ name, domicile, operator }],  one per distinct non-AZNG (domicile, operator) pair
 *   units: Set(normUnit), unitDomicile: Map(normUnit -> domicile), noDomicile, sig }
 *
 * Every distinct domicileSite is searched by account. Every distinct (domicile, operator) pair whose
 * operator is not blank and not AZNG is also searched by its vehicle group, named
 * '<first 3 letters of the domicile>-<OPERATOR>' (ABE40|TUZR -> ABE-TUZR; display name). account-scope.js
 * resolves it by the domicile's account id plus a group name ending in '-<OPERATOR>', so the prefix is
 * never assumed. An operator equal to the site letters (EOFE01|EOFE) is searched too.
 * `sig` changes when the domicile or group set changes.
 */
function scopeFromRows(rows) {
  const doms = new Map();
  const groups = new Map();
  const units = new Set();
  const unitDomicile = new Map();
  let noDomicile = 0;
  try {
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || typeof r !== 'object') continue;
      const unit = normUnit(r.equipmentId);
      if (unit) units.add(unit);
      const dom = normCode(r.domicileSite);
      if (!dom) { noDomicile++; continue; }
      if (unit && !unitDomicile.has(unit)) unitDomicile.set(unit, dom);
      let d = doms.get(dom);
      if (!d) { d = { units: 0, operators: new Set(), groups: new Set(), domicileOnlyUnits: 0 }; doms.set(dom, d); }
      d.units++;
      const op = normCode(r.operator);
      if (!op || op === NO_CARRIER) { d.domicileOnlyUnits++; continue; }
      d.operators.add(op);
      const alpha = (/^[A-Z]+/.exec(dom) || [''])[0];
      const prefix = alpha.slice(0, 3) || dom;
      const name = prefix + '-' + op;
      d.groups.add(name);
      if (!groups.has(name)) groups.set(name, { name, domicile: dom, operator: op });
    }
  } catch (_) { /* partial scope is still valid */ }
  const domiciles = new Map();
  for (const k of Array.from(doms.keys()).sort()) {
    const d = doms.get(k);
    domiciles.set(k, { units: d.units, operators: Array.from(d.operators).sort(), groups: Array.from(d.groups).sort(), domicileOnlyUnits: d.domicileOnlyUnits });
  }
  const groupList = Array.from(groups.keys()).sort().map((k) => groups.get(k));
  const sig = Array.from(domiciles.keys()).join('|') + '#' + groupList.map((g) => g.name).join('|');
  return { domiciles, groups: groupList, units, unitDomicile, noDomicile, sig };
}

module.exports = { fleetRows, fleetUnitSet, fromRows, inScope, scopeFromRows, normCode };
