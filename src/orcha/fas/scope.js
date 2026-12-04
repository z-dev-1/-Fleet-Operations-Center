'use strict';
/**
 * orcha/fas/scope.js — scope v2 (DESIGN 10.2). Pure: no requires.
 *
 * A scope is two dimensions, operators[] and domiciles[]. Per dimension:
 *   ['*']          = All
 *   ['TUZR', ...]  = exactly those (upper-case codes)
 *   []             = none selected
 * Scope v2 (contact.scopeVersion === 2) needs BOTH dimensions to match (AND). Legacy contacts keep the
 * old OR rule in sender-profiles.scopeUnitForSender and never reach unitInScope.
 */

const ALL = '*';

/** Upper-cased, trimmed, de-duped codes; '*' collapses the list to ['*']. Non-arrays become []. */
function normalizeList(v) {
  const src = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/[\s,]+/) : []);
  const out = Array.from(new Set(src.map((s) => String(s).trim()).filter(Boolean).map((s) => (s === ALL ? ALL : s.toUpperCase()))));
  return out.includes(ALL) ? [ALL] : out;
}

const _isAll = (list) => list.length === 1 && list[0] === ALL;

function _matches(list, value) {
  if (_isAll(list)) return true;
  const v = String(value || '').trim().toUpperCase();
  return !!v && list.includes(v);
}

/** v2 rule: (ops has '*' or unit.operator in ops) AND (doms has '*' or unit.domicileSite in doms). Empty dimension = nothing. */
function unitInScope(profile, unit) {
  if (!profile || !unit) return false;
  const ops = normalizeList(profile.operators);
  const doms = normalizeList(profile.domiciles);
  if (!ops.length || !doms.length) return false;
  return _matches(ops, unit.operator) && _matches(doms, unit.domicileSite || unit.site);
}

function _intersects(a, b) {
  if (!a.length || !b.length) return false;
  if (_isAll(a) || _isAll(b)) return true;
  return a.some((x) => b.includes(x));
}

/** Two scopes overlap when their operator sets intersect AND their domicile sets intersect ('*' intersects any non-empty set). */
function scopesOverlap(a, b) {
  if (!a || !b) return false;
  return _intersects(normalizeList(a.operators), normalizeList(b.operators))
    && _intersects(normalizeList(a.domiciles), normalizeList(b.domiciles));
}

/** True when both dimensions hold at least one code (or All): the only shape a v2 contact may be saved with. */
function isComplete(scope) {
  return !!scope && normalizeList(scope.operators).length > 0 && normalizeList(scope.domiciles).length > 0;
}

function isAllAll(scope) {
  return !!scope && _isAll(normalizeList(scope.operators)) && _isAll(normalizeList(scope.domiciles));
}

function _join(list) {
  if (list.length <= 1) return list.join('');
  return list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
}

/** Plain-language scope line, e.g. "Can ask about TUZR units at ABE40 and AVP40." */
function describeScope(scope) {
  const ops = normalizeList(scope && scope.operators);
  const doms = normalizeList(scope && scope.domiciles);
  if (!ops.length || !doms.length) return "Can't ask about any units until you choose a carrier and a domicile.";
  const who = _isAll(ops) ? 'any carrier' : _join(ops);
  const where = _isAll(doms) ? 'at any domicile' : 'at ' + _join(doms);
  return 'Can ask about ' + who + ' units ' + where + '.';
}

module.exports = { ALL, normalizeList, unitInScope, scopesOverlap, isComplete, isAllAll, describeScope };
