'use strict';
/**
 * dealers/validate.js — validateData / validateCounts for the public OEM Dealer
 * Locator files (untrusted data). Pure. Shape checks, clamps, drop-bad-entries
 * with counters. Nothing from the raw objects is kept by reference.
 */
const { parseGeo } = require('./geo');
const { dealerKey, dealerMakes } = require('./route');

const MAX_DEALERS = 5000;
const MAX_ASSIGNMENTS = 20000;
const MAX_SITES = 2000;
const MAX_COUNTS = 5000;

const SITE_RE = /^[A-Za-z0-9_-]{1,16}$/;
const PREF_RE = /^(?:[0-9]|C|S)?$/;
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNIT_TYPES = ['tractor', 'trailer', 'hostler'];

// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/g;

function _str(v, max) {
  if (typeof v !== 'string') return '';
  const s = v.replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}

function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function _unitTypes(v) {
  if (typeof v !== 'string') return [];
  const out = [];
  for (const t of v.toLowerCase().split(/[^a-z]+/)) {
    if (UNIT_TYPES.includes(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

function _tags(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const t of v.slice(0, 40)) {
    if (typeof t !== 'string' || t.length > 40) continue;
    const l = t.toLowerCase();
    if (/^[a-z0-9-]+$/.test(l) && !out.includes(l)) out.push(l);
  }
  return out;
}

function _iso(v) {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? v : null;
}

/**
 * validateData(raw) -> {ok:true, data, stats} | {ok:false, code}
 * data = {dealers:[Dealer], assignments:[{site, dealer(key), preference}], sites:{[CODE]:Site}, lastUpdated}
 */
function validateData(raw) {
  if (!_isObj(raw) || !_isObj(raw.dealers) || !Array.isArray(raw.assignments) || !_isObj(raw.sites)) {
    return { ok: false, code: 'BAD_SHAPE' };
  }
  const names = Object.keys(raw.dealers);
  if (names.length > MAX_DEALERS) return { ok: false, code: 'TOO_MANY' };

  const stats = { dealers: 0, droppedDealers: 0, noGeo: 0, assignments: 0, droppedAssignments: 0, sites: 0, droppedSites: 0 };
  const dealers = [];
  const byKey = new Set();
  const byName = new Map();

  for (const name of names) {
    const d = raw.dealers[name];
    if (BAD_KEYS.has(name) || typeof name !== 'string' || !name.trim() || name.length > 200 || !_isObj(d)) {
      stats.droppedDealers++; continue;
    }
    let key = dealerKey(name);
    if (!key) { stats.droppedDealers++; continue; }
    // A5: a second dealer whose key collides gets "<key>#2" (locator key order).
    if (byKey.has(key)) {
      let n = 2;
      while (byKey.has(key + '#' + n)) n++;
      key = key + '#' + n;
    }
    byKey.add(key);
    const geo = parseGeo(typeof d.geo === 'string' ? d.geo : '');
    if (!geo) stats.noGeo++;
    const rating = String(d.rating == null ? '' : d.rating).trim() === '0' ? '0' : '';
    const rec = {
      key,
      name: _str(name, 200),
      address: _str(d.address, 300),
      city: _str(d.city, 120),
      state: _str(d.state, 20),
      geo,
      phone: _str(d.phone, 120),
      email: _str(d.email, 120),
      poc: _str(d.poc, 120),
      hours: _str(d.hours, 120),
      capabilities: _str(d.capabilities, 600),
      franchise: _str(d.franchise, 120),
      unitTypes: _unitTypes(d.unitTypes),
      rating,
      tags: _tags(d.tags),
    };
    const mk = dealerMakes(rec);
    rec.makes = mk.makes;
    rec.allMakes = mk.allMakes;
    dealers.push(rec);
    byName.set(name, rec);
    stats.dealers++;
  }

  const assignments = [];
  const rawAssign = raw.assignments.slice(0, MAX_ASSIGNMENTS);
  if (raw.assignments.length > MAX_ASSIGNMENTS) stats.droppedAssignments += raw.assignments.length - MAX_ASSIGNMENTS;
  for (const a of rawAssign) {
    if (!_isObj(a) || typeof a.site !== 'string' || !SITE_RE.test(a.site)
      || typeof a.dealer !== 'string' || !byName.has(a.dealer)) { stats.droppedAssignments++; continue; }
    const pref = a.preference == null ? '' : String(a.preference);
    if (!PREF_RE.test(pref)) { stats.droppedAssignments++; continue; }
    assignments.push({ site: a.site.toUpperCase(), dealer: byName.get(a.dealer).key, preference: pref });
    stats.assignments++;
  }

  // A3: a dealer whose assignments are ALL preference '0' is an on-site vendor.
  const prefsByDealer = new Map();
  for (const a of assignments) {
    if (!prefsByDealer.has(a.dealer)) prefsByDealer.set(a.dealer, []);
    prefsByDealer.get(a.dealer).push(a.preference);
  }
  for (const d of dealers) {
    const prefs = prefsByDealer.get(d.key);
    d.onsiteOnly = !!(prefs && prefs.length && prefs.every((p) => p === '0'));
  }

  const sites = {};
  const siteCodes = Object.keys(raw.sites);
  for (const code of siteCodes.slice(0, MAX_SITES)) {
    const s = raw.sites[code];
    if (BAD_KEYS.has(code) || !SITE_RE.test(code) || !_isObj(s)) { stats.droppedSites++; continue; }
    const up = code.toUpperCase();
    sites[up] = {
      code: up,
      address: _str(s.address, 300),
      geo: parseGeo(typeof s.geo === 'string' ? s.geo : ''),
      fasName: _str(s.fasName, 300),
      region: _str(s.region, 60),
    };
    stats.sites++;
  }
  if (siteCodes.length > MAX_SITES) stats.droppedSites += siteCodes.length - MAX_SITES;

  return {
    ok: true,
    data: { dealers, assignments, sites, lastUpdated: _iso(raw.lastUpdated) },
    stats,
  };
}

/**
 * validateCounts(raw) -> {ok:true, counts:{[locator name]:int 0..500}, lastUpdated, totalOpen} | {ok:false, code}
 */
function validateCounts(raw) {
  if (!_isObj(raw) || !_isObj(raw.counts)) return { ok: false, code: 'BAD_SHAPE' };
  const names = Object.keys(raw.counts);
  if (names.length > MAX_COUNTS) return { ok: false, code: 'TOO_MANY' };
  const counts = {};
  for (const n of names) {
    if (BAD_KEYS.has(n) || n.length > 200) continue;
    const v = raw.counts[n];
    if (!Number.isInteger(v) || v < 0 || v > 500) continue;
    counts[n] = v;
  }
  const total = Number.isInteger(raw.totalOpen) && raw.totalOpen >= 0 ? raw.totalOpen : null;
  return { ok: true, counts, lastUpdated: _iso(raw.lastUpdated), totalOpen: total };
}

module.exports = { validateData, validateCounts, SITE_RE, MAX_DEALERS };
