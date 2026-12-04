'use strict';
/**
 * dealers/route.js — pure dealer helpers decided from STRUCTURED fields only
 * (the `franchise` pieces and the locator tags, never the free-text
 * `capabilities`, except the exact phrase "all makes").
 *
 *   dealerKey(name)        normalized dealer identity (A5)
 *   dealerMakes(dealer)    {makes, allMakes} (A6)
 *   routeOf(dealer)        {integrated, method, label, short} (A15)
 *   networkOf(dealer)      volvo | paccar | dtna | independent
 *   sameVendor(a, b)       vendor string vs dealer name (5.2 step 1h)
 */

const KNOWN_MAKES = [
  'KENWORTH', 'PETERBILT', 'PACCAR', 'FREIGHTLINER', 'WESTERN STAR', 'VOLVO', 'MACK',
  'INTERNATIONAL', 'NAVISTAR', 'DAIMLER', 'DTNA', 'HINO', 'ISUZU', 'STERLING', 'AUTOCAR', 'FORD',
];

const TAG_MAKES = {
  'partner-volvo-uptime': ['VOLVO'],
  'partner-paccar': ['KENWORTH', 'PETERBILT', 'PACCAR'],
  'partner-dtna': ['FREIGHTLINER', 'WESTERN STAR', 'DAIMLER'],
};

const VENDOR_STOP_WORDS = new Set([
  'fleet', 'services', 'service', 'solutions', 'inc', 'llc', 'co', 'company',
  'the', 'and', 'group', 'trucks', 'truck', 'center', 'centers',
]);

function normName(s) {
  if (typeof s !== 'string') return '';
  return s
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const dealerKey = normName;

function _tags(d) { return Array.isArray(d && d.tags) ? d.tags : []; }

function _makesOfFranchise(franchise) {
  const out = [];
  if (typeof franchise !== 'string') return out;
  for (const piece of franchise.split(/[,/;&]/)) {
    const p = piece.trim().toUpperCase();
    if (!p) continue;
    for (const mk of KNOWN_MAKES) {
      if (new RegExp('(^|[^A-Z0-9])' + mk + '($|[^A-Z0-9])').test(p) && !out.includes(mk)) out.push(mk);
    }
  }
  return out;
}

function dealerMakes(dealer) {
  const makes = _makesOfFranchise(dealer && dealer.franchise);
  for (const t of _tags(dealer)) {
    for (const mk of (TAG_MAKES[t] || [])) if (!makes.includes(mk)) makes.push(mk);
  }
  const phrase = /\ball makes\b/i;
  const allMakes = !!(dealer && (phrase.test(String(dealer.capabilities || '')) || phrase.test(String(dealer.franchise || ''))));
  return { makes, allMakes };
}

const METHOD_LABELS = {
  reach: 'Relay Garage/Reach',
  decisiv: 'Decisiv portal',
  dtna: 'DTNA portal',
  broker: 'Broker via TA or similar',
  direct: 'direct with dealer',
};

function routeOf(dealer) {
  const tags = _tags(dealer);
  if (tags.includes('integration-reach')) {
    return {
      integrated: true,
      method: 'reach',
      label: 'Relay Garage/Reach \u2013 assign directly in RG',
      short: METHOD_LABELS.reach,
    };
  }
  const fr = _makesOfFranchise(dealer && dealer.franchise);
  let method = 'direct';
  if (fr.includes('VOLVO') || fr.includes('MACK') || tags.includes('partner-volvo-uptime')) method = 'decisiv';
  else if (tags.includes('partner-dtna') || fr.includes('FREIGHTLINER') || fr.includes('WESTERN STAR')) method = 'dtna';
  else if (tags.includes('route-none')) method = 'broker';
  return {
    integrated: false,
    method,
    label: 'Not in Relay Garage \u00b7 via ' + METHOD_LABELS[method],
    short: METHOD_LABELS[method],
  };
}

function networkOf(dealer) {
  const tags = _tags(dealer);
  if (tags.includes('partner-volvo-uptime')) return 'volvo';
  if (tags.includes('partner-paccar')) return 'paccar';
  if (tags.includes('partner-dtna')) return 'dtna';
  return 'independent';
}

function _reduceVendor(vendor) {
  if (typeof vendor !== 'string') return [];
  const noParens = vendor.replace(/\([^)]*\)/g, ' ');
  return normName(noParens).split(' ').filter((t) => t && !VENDOR_STOP_WORDS.has(t));
}

function sameVendor(vendorName, dealerName) {
  const vTokens = _reduceVendor(vendorName);
  if (!vTokens.length) return false;
  const nd = normName(dealerName);
  if (!nd) return false;
  const v = vTokens.join(' ');
  if (nd === v) return true;
  if (nd.startsWith(v + ' ')) return true;
  if (vTokens.length >= 2) {
    const dTokens = new Set(nd.split(' '));
    const long = vTokens.filter((t) => t.length >= 3);
    if (long.length && long.every((t) => dTokens.has(t))) return true;
  }
  return false;
}

module.exports = {
  normName, dealerKey, dealerMakes, routeOf, networkOf, sameVendor, KNOWN_MAKES, METHOD_LABELS,
};
