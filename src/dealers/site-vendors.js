'use strict';
/**
 * dealers/site-vendors.js — passive capture of each site's primary vendor from the
 * AAP vendor recommendation engine (VRE) results the app ALREADY obtains (DESIGN 25).
 *
 * This module makes no VRE call and never writes anything to AAP. Hosts call
 * noteRecommendation(...) inside try/catch after they read a recommendation; it never
 * throws and is never awaited by the host flow.
 *
 *   noteRecommendation({site, unitId, area, vendor, ruleName, autoAssignable, source, via})
 *   primaryFor(site)  -> {vendor, ruleName, autoAssignable, source, unitId, area, at} | null  (used as the pick's `exclude`)
 *   viewFor(site)     -> {primary, tires, tow, rca} for the Sites card (read-only, with source and age)
 *
 * Store `sitePrimaryVendors` = {version:1, bySite:{[SITE]:{primary|null, byArea:{[AREA]:{vendor, ruleName, source, unitId, at}}}}}
 */
const { SITE_PRIMARY_1P_RE } = require('./route');

const KEY = 'sitePrimaryVendors';
const MAX_SITES = 500;
const MAX_AREAS = 20;
const SITE_RE = /^[A-Z0-9_-]{1,16}$/;
const TIRE_RE = /^TIRE/;
const TOW_RE = /^TOW/;
const RCA_AREA = 'RCA';

const _noop = () => {};

// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/g;
const _clean = (v, max) => String(v == null ? '' : v).replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function createSiteVendors(deps) {
  const d = deps || {};
  const store = d.store;
  const now = d.now || Date.now;
  const log = d.logger || { info: _noop, warn: _noop, error: _noop, debug: _noop };

  function _doc() {
    let doc = null;
    try { doc = store ? store.load(KEY, null) : null; } catch (_) { doc = null; }
    if (!doc || doc.version !== 1 || !doc.bySite || typeof doc.bySite !== 'object') doc = { version: 1, bySite: {} };
    return doc;
  }

  function _evictSites(doc) {
    const codes = Object.keys(doc.bySite);
    if (codes.length <= MAX_SITES) return;
    const latest = (c) => {
      const s = doc.bySite[c];
      const ats = Object.values(s.byArea || {}).map((x) => x.at || 0);
      if (s.primary && s.primary.at) ats.push(s.primary.at);
      return ats.length ? Math.max(...ats) : 0;
    };
    codes.sort((a, b) => latest(a) - latest(b));
    for (const c of codes.slice(0, codes.length - MAX_SITES)) delete doc.bySite[c];
  }

  function noteRecommendation(input) {
    try {
      const i = input || {};
      const site = _clean(i.site, 16).toUpperCase();
      const vendor = _clean(i.vendor, 80);
      if (!SITE_RE.test(site)) return { ok: false, code: 'BAD_SITE' };
      if (!vendor) return { ok: false, code: 'NO_VENDOR' };
      const source = i.source === 'RCA' ? 'RCA' : 'VRE';
      const area = _clean(i.area, 40).toUpperCase();
      const ruleName = _clean(i.ruleName, 120);
      const unitId = _clean(i.unitId, 32);
      const at = now();
      const doc = _doc();
      const s = doc.bySite[site] || { primary: null, byArea: {} };
      if (!s.byArea || typeof s.byArea !== 'object') s.byArea = {};
      const isTiresOrTow = TIRE_RE.test(area) || TOW_RE.test(area);

      const areaKey = source === 'RCA' ? RCA_AREA : (area || 'GENERAL');
      const prevArea = s.byArea[areaKey];
      if (!prevArea || (prevArea.at || 0) <= at) s.byArea[areaKey] = { vendor, ruleName, source, unitId, at };
      const areaKeys = Object.keys(s.byArea);
      if (areaKeys.length > MAX_AREAS) {
        areaKeys.sort((a, b) => (s.byArea[a].at || 0) - (s.byArea[b].at || 0));
        for (const k of areaKeys.slice(0, areaKeys.length - MAX_AREAS)) delete s.byArea[k];
      }

      const rec = { vendor, ruleName, autoAssignable: i.autoAssignable === true, source, unitId, area, at };
      if (source === 'VRE') {
        // Tires/TOW captures only update byArea. Another area replaces the primary when it is
        // newer than the stored one, or when the stored one came from RCA.
        if (!isTiresOrTow) {
          const cur = s.primary;
          if (!cur || cur.source === 'RCA' || (cur.at || 0) <= at) s.primary = rec;
        }
      } else if (!isTiresOrTow && SITE_PRIMARY_1P_RE.test(vendor)) {
        // RCA (the WR's assigned vendor): only while the site has no VRE-sourced primary,
        // only for a 1P vendor, and never from a Tires or TOW WR. It never replaces a VRE primary.
        const cur = s.primary;
        if (!cur || (cur.source === 'RCA' && (cur.at || 0) <= at)) s.primary = rec;
      }
      doc.bySite[site] = s;
      _evictSites(doc);
      store.save(KEY, doc);
      return { ok: true };
    } catch (e) {
      try { log.warn('[site-vendors] capture skipped: ' + (e && e.code || 'ERR')); } catch (_) { /* never throw */ }
      return { ok: false, code: 'ERR' };
    }
  }

  function primaryFor(site) {
    try {
      const s = _doc().bySite[_clean(site, 16).toUpperCase()];
      return s && s.primary ? Object.assign({}, s.primary) : null;
    } catch (_) { return null; }
  }

  function viewFor(site) {
    try {
      const s = _doc().bySite[_clean(site, 16).toUpperCase()];
      if (!s) return null;
      const pick = (re) => {
        const k = Object.keys(s.byArea || {}).filter((a) => re.test(a)).sort((a, b) => (s.byArea[b].at || 0) - (s.byArea[a].at || 0))[0];
        return k ? Object.assign({ area: k }, s.byArea[k]) : null;
      };
      const rca = s.byArea && s.byArea[RCA_AREA] ? Object.assign({ area: RCA_AREA }, s.byArea[RCA_AREA]) : null;
      return { primary: s.primary ? Object.assign({}, s.primary) : null, tires: pick(TIRE_RE), tow: pick(TOW_RE), rca };
    } catch (_) { return null; }
  }

  return { noteRecommendation, primaryFor, viewFor };
}

let _singleton = null;
function getSiteVendors() {
  if (_singleton) return _singleton;
  let logger = null;
  try { logger = require('../utils/logger')('site-vendors'); } catch (_) { logger = null; }
  _singleton = createSiteVendors({ store: require('../store'), logger: logger || undefined });
  return _singleton;
}

/** Fire-and-forget helper for hosts: never throws, never awaits. */
function note(input) {
  try { return getSiteVendors().noteRecommendation(input); } catch (_) { return { ok: false, code: 'ERR' }; }
}

module.exports = { createSiteVendors, getSiteVendors, note, SITE_PRIMARY_1P_RE, KEY };
