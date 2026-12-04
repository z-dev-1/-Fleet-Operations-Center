'use strict';
/**
 * autopilot/dealer-pick.js — the PURE dealer pick rule (Contact Book redesign, DESIGN 5.2/5.3).
 *
 * No imports, no IO, no clock, no randomness. Everything the rule needs is injected by the
 * main-side service (src/dealers/auto-pick.js): candidates, merged open-unit counts, the user's
 * per-dealer flags, the site primary vendor keys to exclude, the thresholds and an optional
 * per-journey override. Same input gives the same output; the input is never mutated.
 *
 * Rule (user's, Additions 3, 3b, 3c, 6b):
 *   1. Candidates: drop Off, Do-not-use, locator rating 0, on-site-only, wrong unit type, wrong make
 *      ("All makes" matches any), non-CNG dealers for a CNG / unknown-fuel unit, excluded vendors.
 *   2. Sort by distance. Normal list = not Last-resort and rated 2 stars or more (unrated = 3);
 *      last-resort list = flagged Last resort OR rated 1 star.
 *   3. choose(list): drop FULL dealers (open >= capacity); integrated (Reach) tie-break inside tieMi
 *      only for equal load and rating; take the closest with room unless the next closest with room
 *      is clearly better (>= lessBy fewer open units OR >= starsUp more stars).
 *   4. Normal list first, then the last-resort list, then the nearest dealer as "needs review".
 */

const R_MI = 3958.8;
const NONE_REASON = 'needs review: all dealers busy / none found';

// unit make -> the dealer makes it may be served by
const MAKE_ALIASES = {
  KENWORTH: ['KENWORTH', 'PACCAR'],
  PETERBILT: ['PETERBILT', 'PACCAR'],
  PACCAR: ['PACCAR', 'KENWORTH', 'PETERBILT'],
  FREIGHTLINER: ['FREIGHTLINER', 'DTNA', 'DAIMLER'],
  'WESTERN STAR': ['WESTERN STAR', 'DTNA'],
  VOLVO: ['VOLVO'],
  MACK: ['MACK'],
  INTERNATIONAL: ['INTERNATIONAL', 'NAVISTAR'],
};

const DEFAULTS = { capacity: 4, lessBy: 2, starsUp: 2, tieMi: 5 };

function _rad(d) { return (d * Math.PI) / 180; }

function _miles(a, b) {
  const dLat = _rad(b[0] - a[0]);
  const dLng = _rad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(_rad(a[0])) * Math.cos(_rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R_MI * Math.asin(Math.min(1, Math.sqrt(s)));
}

function _int(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function _settings(s) {
  const o = s && typeof s === 'object' ? s : {};
  const tie = Number(o.tieMi);
  return {
    capacity: _int(o.capacity, 1, 20, DEFAULTS.capacity),
    lessBy: _int(o.lessBy, 1, 10, DEFAULTS.lessBy),
    starsUp: _int(o.starsUp, 1, 4, DEFAULTS.starsUp),
    tieMi: Number.isFinite(tie) ? Math.max(0, Math.min(50, Math.round(tie * 10) / 10)) : DEFAULTS.tieMi,
  };
}

function _stars(n) { return '\u2605'.repeat(n); }
function _mi(n) { return (Math.round(n * 10) / 10).toFixed(1); }

function _emptyResult(reasonCode, reason, extra) {
  return Object.assign({
    status: 'needs_review', key: null, miles: null, open: null, reasonCode, reason, notes: [], steps: [], skipped: [],
    swappedFrom: null, tiedWith: null, decidedBy: null, tieBreak: false, stars: 0, usedLastResort: false,
    fallbackNearest: false, removed: [],
  }, extra || {});
}

function _validInput(input) {
  if (!input || typeof input !== 'object') return false;
  const u = input.unit; const o = input.origin;
  if (!u || typeof u !== 'object' || !o || typeof o !== 'object') return false;
  if (!Number.isFinite(Number(o.lat)) || !Number.isFinite(Number(o.lng))) return false;
  if (!Array.isArray(input.candidates)) return false;
  return true;
}

function _pickInner(input) {
  const unit = input.unit;
  const origin = [Number(input.origin.lat), Number(input.origin.lng)];
  const S = _settings(input.settings);
  const flags = input.flags && typeof input.flags === 'object' ? input.flags : {};
  const openMap = input.open && typeof input.open === 'object' ? input.open : {};
  const excludeSet = new Set(Array.isArray(input.exclude) ? input.exclude : []);
  const overrideKey = typeof input.override === 'string' && input.override ? input.override : null;

  const make = String(unit.make || '').trim().toUpperCase();
  const type = String(unit.type || 'tractor').toLowerCase();
  const fuelIn = String(unit.fuel || 'unknown').toLowerCase();
  const fuel = fuelIn === 'cng' || fuelIn === 'diesel' ? fuelIn : 'unknown';
  const aliases = make ? (MAKE_ALIASES[make] || [make]) : [];
  const makeLabel = make || 'unknown make';

  const flagOf = (k) => {
    const f = flags[k];
    return f && typeof f === 'object' ? f : {};
  };
  const starsOf = (c) => {
    const s = Number(flagOf(c.key).stars);
    return Number.isInteger(s) && s >= 1 && s <= 5 ? s : 3;
  };
  const isRated = (c) => {
    const s = Number(flagOf(c.key).stars);
    return Number.isInteger(s) && s >= 1 && s <= 5;
  };
  const openOf = (c) => {
    const n = Number(openMap[c.key]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const starText = (c) => _stars(starsOf(c)) + (isRated(c) ? '' : ' (unrated)');

  const notes = [];
  const steps = [];
  const removed = [];
  if (input.openKnown === false) notes.push('open-unit counts unavailable, treated as 0');
  if (fuel === 'unknown') notes.push('fuel type unknown, CNG dealer required to be safe');
  steps.push(makeLabel + ' ' + type + ' \u00b7 ' + (fuel === 'cng' ? 'CNG unit \u2192 only CNG dealers'
    : fuel === 'diesel' ? 'diesel unit \u2192 any dealer' : 'fuel unknown \u2192 only CNG dealers'));

  // 1. Candidate set (each removal recorded with its reason)
  const base = [];
  let cngRemoved = 0;
  for (const c of input.candidates) {
    if (!c || typeof c !== 'object' || typeof c.key !== 'string') continue;
    const g = Array.isArray(c.geo) && c.geo.length === 2 ? [Number(c.geo[0]), Number(c.geo[1])] : null;
    if (!g || !Number.isFinite(g[0]) || !Number.isFinite(g[1])) { removed.push({ key: c.key, why: 'no location' }); continue; }
    const f = flagOf(c.key);
    if (f.on === false) { removed.push({ key: c.key, why: 'turned off by you' }); continue; }
    if (f.st === 'dnu') { removed.push({ key: c.key, why: 'marked Do not use' }); continue; }
    if (String(c.rating) === '0') { removed.push({ key: c.key, why: 'locator: Do Not Use' }); continue; }
    if (c.onsiteOnly === true) { removed.push({ key: c.key, why: 'on-site vendor only' }); continue; }
    base.push({ c, geo: g });
  }

  const eligible = [];
  for (const b of base) {
    const c = b.c;
    const types = Array.isArray(c.unitTypes) ? c.unitTypes : [];
    if (types.length && !types.includes(type)) { removed.push({ key: c.key, why: "doesn't take " + type + 's' }); continue; }
    const dm = Array.isArray(c.makes) ? c.makes : [];
    const serves = c.allMakes === true || (aliases.length > 0 && aliases.some((a) => dm.includes(a)));
    if (!serves) { removed.push({ key: c.key, why: "doesn't service " + makeLabel }); continue; }
    const tags = Array.isArray(c.tags) ? c.tags : [];
    if (fuel !== 'diesel' && !tags.includes('cng')) { cngRemoved++; removed.push({ key: c.key, why: fuel === 'cng' ? 'not a CNG dealer' : 'not CNG (fuel unknown \u2192 CNG required)' }); continue; }
    if (excludeSet.has(c.key)) { removed.push({ key: c.key, why: 'primary vendor (already rejected)' }); continue; }
    eligible.push({ c, geo: b.geo, miles: _miles(origin, b.geo) });
  }

  const byDistance = (a, b) => (a.miles - b.miles) || String(a.c.name || a.c.key).localeCompare(String(b.c.name || b.c.key));
  const nameOf = (e) => String(e.c.name || e.c.key);
  const place = (e) => {
    const loc = [e.c.city, e.c.state].filter((x) => typeof x === 'string' && x).join(', ');
    return nameOf(e) + (loc ? ' \u2013 ' + loc : '');
  };
  const snap = (e) => ({ key: e.c.key, name: nameOf(e), miles: Math.round(e.miles * 10) / 10, open: openOf(e.c) });

  // Override (5.6): the user's own pick wins; exclusions a-d and the CNG filter still apply.
  if (overrideKey) {
    const ob = base.find((b) => b.c.key === overrideKey);
    if (!ob) {
      notes.push('your pick is not usable (turned off, Do not use, rated 0 or on-site only); autopilot rule used');
    } else if (fuel !== 'diesel' && !(Array.isArray(ob.c.tags) && ob.c.tags.includes('cng'))) {
      notes.push('your pick is not a CNG dealer; autopilot rule used');
    } else {
      const e = { c: ob.c, geo: ob.geo, miles: _miles(origin, ob.geo) };
      notes.push('your pick (overrides autopilot)');
      steps.push('Your pick: ' + place(e));
      return {
        status: 'picked', key: e.c.key, miles: Math.round(e.miles * 10) / 10, open: openOf(e.c), reasonCode: 'OVERRIDE',
        reason: 'your pick \u00b7 ' + place(e) + ' \u00b7 ' + _mi(e.miles) + ' mi \u00b7 ' + openOf(e.c) + ' open \u00b7 ' + starText(e.c),
        notes, steps, skipped: [], swappedFrom: null, tiedWith: null, decidedBy: null, tieBreak: false, stars: starsOf(e.c),
        usedLastResort: false, fallbackNearest: false, removed,
      };
    }
  }

  eligible.sort(byDistance);

  // 6 (empty set): nothing eligible at all
  if (!eligible.length) {
    let code = 'NONE_FOUND'; let text = NONE_REASON;
    if (cngRemoved > 0 && fuel === 'cng') { code = 'NO_CNG_DEALER'; text = 'needs review: no CNG dealer in range'; }
    else if (cngRemoved > 0 && fuel === 'unknown') { code = 'FUEL_UNKNOWN_NO_CNG'; text = 'needs review: fuel type unknown, no CNG dealer'; }
    steps.push(text);
    return _emptyResult(code, text, { notes, steps, removed });
  }

  const isLast = (e) => flagOf(e.c.key).st === 'last' || starsOf(e.c) <= 1;
  const normal = eligible.filter((e) => !isLast(e));
  const lastList = eligible.filter((e) => isLast(e));
  const skippedAll = [];

  function choose(list) {
    const withRoom = [];
    const skippedHere = [];
    for (const e of list) {
      if (openOf(e.c) >= S.capacity) {
        skippedHere.push(snap(e));
        steps.push('Skipped ' + nameOf(e) + ' (' + _mi(e.miles) + ' mi): ' + openOf(e.c) + ' open units, full at ' + S.capacity);
      } else {
        withRoom.push(e);
      }
    }
    for (const s of skippedHere) skippedAll.push(s);
    if (!withRoom.length) return null;

    // Integrated (Reach) tie-break: only inside tieMi of the head, only for equal load and rating.
    const h = withRoom[0];
    const ordered = withRoom.slice();
    const inG = (e) => e === h || (e.miles - h.miles <= S.tieMi && openOf(e.c) === openOf(h.c) && starsOf(e.c) === starsOf(h.c));
    const positions = [];
    const gList = [];
    ordered.forEach((e, i) => { if (inG(e)) { positions.push(i); gList.push(e); } });
    let headReordered = false;
    if (gList.length > 1) {
      const reordered = gList.filter((e) => e.c.integrated === true).concat(gList.filter((e) => e.c.integrated !== true));
      positions.forEach((pos, i) => { ordered[pos] = reordered[i]; });
      headReordered = ordered[0] !== h;
    }

    const p = ordered[0];
    const alt = ordered[1] || null;
    let chosen = p;
    let swappedFrom = null;
    let decidedBy = null;
    if (alt) {
      const loadBetter = openOf(p.c) - openOf(alt.c) >= S.lessBy;
      const ratingBetter = starsOf(alt.c) - starsOf(p.c) >= S.starsUp;
      if (loadBetter || ratingBetter) {
        chosen = alt;
        swappedFrom = { key: p.c.key, name: nameOf(p), miles: Math.round(p.miles * 10) / 10, open: openOf(p.c), stars: starsOf(p.c) };
        decidedBy = loadBetter && ratingBetter ? 'both' : (loadBetter ? 'load' : 'rating');
        if (loadBetter) steps.push(nameOf(p) + ' is closest but has ' + openOf(p.c) + ' open; ' + nameOf(alt) + ' has ' + openOf(alt.c) + ' \u2192 better');
        if (ratingBetter) steps.push(nameOf(p) + ' is closest but rated ' + _stars(starsOf(p.c)) + '; next closest rated ' + _stars(starsOf(alt.c)) + ' \u2192 better');
      }
    }
    const tieBreak = headReordered && chosen === p;
    if (tieBreak) steps.push('Integrated tie-break: ' + nameOf(p) + ' (Reach) ahead of ' + nameOf(h) + ' (equal load and rating, within ' + S.tieMi + ' mi)');
    return { chosen, swappedFrom, decidedBy, tieBreak, tiedWith: tieBreak ? { key: h.c.key, name: nameOf(h), miles: Math.round(h.miles * 10) / 10, open: openOf(h.c), stars: starsOf(h.c) } : null };
  }

  let outcome = choose(normal);
  let usedLastResort = false;
  if (!outcome) {
    outcome = choose(lastList);
    if (outcome) usedLastResort = true;
  }

  if (!outcome) {
    // All dealers full: the nearest dealer of the whole set, flagged for review.
    const e = eligible[0];
    steps.push(NONE_REASON);
    return {
      status: 'needs_review', key: e.c.key, miles: Math.round(e.miles * 10) / 10, open: openOf(e.c), reasonCode: 'ALL_FULL',
      reason: NONE_REASON, notes, steps, skipped: skippedAll, swappedFrom: null, tiedWith: null, decidedBy: null,
      tieBreak: false, stars: starsOf(e.c), usedLastResort: false, fallbackNearest: true, removed,
    };
  }

  const e = outcome.chosen;
  let reason = place(e) + ' \u00b7 ' + _mi(e.miles) + ' mi \u00b7 ' + openOf(e.c) + ' open \u00b7 ' + starText(e.c);
  if (outcome.swappedFrom) {
    const s = outcome.swappedFrom;
    const bits = [];
    if (outcome.decidedBy === 'load' || outcome.decidedBy === 'both') bits.push('has ' + s.open + ' open');
    if (outcome.decidedBy === 'rating' || outcome.decidedBy === 'both') bits.push('rated ' + _stars(s.stars));
    reason += '; closest (' + s.name + ', ' + _mi(s.miles) + ' mi) ' + bits.join(' and ');
  }
  if (skippedAll.length) reason += '; skipped ' + skippedAll.length + ' full';
  if (usedLastResort) reason += '; last resort';
  if (outcome.tieBreak) reason += '; integrated tie-break';

  return {
    status: 'picked', key: e.c.key, miles: Math.round(e.miles * 10) / 10, open: openOf(e.c), reasonCode: 'PICKED', reason,
    notes, steps, skipped: skippedAll, swappedFrom: outcome.swappedFrom, tiedWith: outcome.tiedWith, decidedBy: outcome.decidedBy,
    tieBreak: outcome.tieBreak, stars: starsOf(e.c), usedLastResort, fallbackNearest: false, removed,
  };
}

function pickDealer(input) {
  if (!_validInput(input)) return _emptyResult('NONE_FOUND', NONE_REASON);
  try {
    return _pickInner(input);
  } catch (_) {
    return _emptyResult('NONE_FOUND', NONE_REASON);
  }
}

module.exports = { pickDealer, MAKE_ALIASES, DEFAULTS };
