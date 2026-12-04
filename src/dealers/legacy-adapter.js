'use strict';
/**
 * dealers/legacy-adapter.js — pure. Turns a validated locator dealer into the
 * vendor-shaped record the old contact-book consumers expected, so their output
 * shapes do not change (DESIGN 8, "Legacy adapter").
 *
 *   toLegacyVendor(dealer, ctx) -> LegacyVendor
 *   legacyVendors(snapshot, {siteCode, unitType}) -> LegacyVendor[]
 *
 * ctx = { assignments:[{site, dealer(key), preference}], sites:{[CODE]:{geo}}, open:number|null }
 * snapshot = locator.peek() view ({dealers, assignments, sites, openUnits})
 */
const { miles } = require('./geo');
const { routeOf, networkOf } = require('./route');
const { phonesOf } = require('./phone');

const AFFILIATION = { volvo: 'volvo-uptime', paccar: 'paccar', dtna: 'dtna', independent: 'independent' };

function slugOf(dealer) {
  return String(dealer.key || dealer.name || '').replace(/#/g, '-').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

/** street/city/state/zip from `address`; never assumes a two-letter state (live: "Illinois", "USA", ""). */
function splitAddress(dealer) {
  const address = String(dealer.address || '');
  const groups = address.split(',').map((s) => s.trim()).filter(Boolean);
  const last = groups[groups.length - 1] || '';
  const m = /^([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/.exec(last);
  if (m && groups.length >= 2) {
    const rest = groups.slice(0, -1);
    let city = dealer.city || '';
    if (rest.length >= 2) city = rest.pop();
    return { street: rest.join(', '), city, state: m[1].toUpperCase(), zip: m[2] };
  }
  return { street: address, city: dealer.city || '', state: String(dealer.state || '').slice(0, 20), zip: '' };
}

function toLegacyVendor(dealer, ctx) {
  const c = ctx || {};
  const a = splitAddress(dealer);
  const route = routeOf(dealer);
  const mine = (c.assignments || []).filter((x) => x.dealer === dealer.key);
  const domiciles = [];
  const preferenceByDomicile = {};
  const mileageByDomicile = {};
  let best = null;
  for (const x of mine) {
    if (x.preference === '0') continue;
    if (!domiciles.includes(x.site)) domiciles.push(x.site);
    if (/^[1-9]$/.test(x.preference)) {
      const n = Number(x.preference);
      preferenceByDomicile[x.site] = n;
      if (best == null || n < best) best = n;
    } else if (x.preference === 'C' || x.preference === 'S') {
      preferenceByDomicile[x.site] = x.preference;
    }
    const site = c.sites && c.sites[x.site];
    if (site && site.geo && dealer.geo) {
      mileageByDomicile[x.site] = Math.round(miles(site.geo, dealer.geo) * 10) / 10;
    }
  }
  // Empty makes means "all makes" for these consumers (the old free-text filter wrongly
  // excluded "All makes" dealers). The pick itself uses the stricter A6 rule.
  const allMakes = !!dealer.allMakes || !(dealer.makes && dealer.makes.length);
  const makes = allMakes ? [] : dealer.makes.slice();
  return {
    id: 'dl:' + slugOf(dealer),
    type: 'vendor',
    name: dealer.name,
    company: dealer.name,
    street: a.street,
    city: a.city,
    state: a.state,
    zip: a.zip,
    phone: dealer.phone,
    phones: phonesOf(dealer.phone),
    email: dealer.email,
    poc: dealer.poc,
    makes,
    make: makes[0] || '',
    allMakes,
    cng: dealer.tags.includes('cng'),
    mobile: dealer.tags.includes('mobile'),
    domiciles,
    mileageByDomicile,
    preferenceByDomicile,
    preference: best,
    affiliation: AFFILIATION[networkOf(dealer)] || 'independent',
    prefTags: dealer.tags.slice(),
    hours: dealer.hours,
    reach: route.integrated,
    openUnits: Number.isInteger(c.open) ? c.open : null,
    source: 'dealer-locator',
  };
}

function legacyVendors(snapshot, query) {
  if (!snapshot || !Array.isArray(snapshot.dealers)) return [];
  const q = query || {};
  const site = typeof q.siteCode === 'string' ? q.siteCode.toUpperCase() : '';
  if (!site) return [];
  const here = new Set();
  for (const x of snapshot.assignments || []) if (x.site === site && x.preference !== '0') here.add(x.dealer);
  const out = [];
  for (const dl of snapshot.dealers) {
    if (!here.has(dl.key) || dl.rating === '0' || dl.onsiteOnly) continue;
    if (q.unitType && dl.unitTypes.length && !dl.unitTypes.includes(q.unitType)) continue;
    const open = typeof snapshot.openUnits === 'function' ? snapshot.openUnits(dl.name) : null;
    out.push(toLegacyVendor(dl, { assignments: snapshot.assignments, sites: snapshot.sites, open }));
  }
  out.sort((a, b) => {
    const ma = a.mileageByDomicile[site]; const mb = b.mileageByDomicile[site];
    const na = Number.isFinite(ma) ? ma : Infinity; const nb = Number.isFinite(mb) ? mb : Infinity;
    return (na - nb) || a.name.localeCompare(b.name);
  });
  return out;
}

module.exports = { toLegacyVendor, legacyVendors, splitAddress };
