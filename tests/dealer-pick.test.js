import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { pickDealer } = require('../src/autopilot/dealer-pick');
const { validateData } = require('../src/dealers/validate');
const { rawData } = require('./fixtures/dealers/make-raw.cjs');

const ORIGIN = { lat: 40, lng: -75 };
const north = (mi) => [40 + mi / 69.09, -75];
function dealer(key, mi, o) {
  return Object.assign({
    key, name: key, geo: north(mi), city: 'Town', state: 'PA', address: '', phone: '', poc: '', rating: '', tags: [],
    unitTypes: [], makes: [], allMakes: true, onsiteOnly: false, pref: null, integrated: false,
  }, o);
}
function run(candidates, o) {
  const x = o || {};
  return pickDealer({
    unit: Object.assign({ id: 'T1', make: 'VOLVO', type: 'tractor', fuel: 'diesel' }, x.unit),
    origin: ORIGIN, candidates, open: x.open || {}, openKnown: x.openKnown !== false, flags: x.flags || {},
    exclude: x.exclude || [], settings: x.settings || {}, override: x.override || null,
  });
}

describe('pickDealer AC-7: load rule', () => {
  it('closest under 4 open is chosen', () => {
    const r = run([dealer('a', 5), dealer('b', 9)], { open: { a: 1, b: 1 } });
    expect(r).toMatchObject({ status: 'picked', key: 'a', reasonCode: 'PICKED', decidedBy: null });
  });
  it('closest at 4+ goes to the next closest under 4', () => {
    const r = run([dealer('a', 5), dealer('b', 9)], { open: { a: 4, b: 1 } });
    expect(r.key).toBe('b');
    expect(r.skipped).toEqual([{ key: 'a', name: 'a', miles: 5, open: 4 }]);
    expect(r.reason).toContain('skipped 1 full');
  });
  it('closest 3 with next closest 0 or 1 picks the next (swap); with 2 keeps the closest', () => {
    for (const n of [0, 1]) {
      const r = run([dealer('a', 5), dealer('b', 9)], { open: { a: 3, b: n } });
      expect(r).toMatchObject({ key: 'b', decidedBy: 'load' });
      expect(r.swappedFrom).toMatchObject({ key: 'a', open: 3 });
      expect(r.reason).toContain('closest (a, 5.0 mi) has 3 open');
    }
    expect(run([dealer('a', 5), dealer('b', 9)], { open: { a: 3, b: 2 } }).key).toBe('a');
  });
  it('closest 3, next FULL, third at 0 picks the third (next closest WITH ROOM)', () => {
    const r = run([dealer('a', 5), dealer('b', 9), dealer('c', 14)], { open: { a: 3, b: 4, c: 0 } });
    expect(r.key).toBe('c');
    expect(r.swappedFrom.key).toBe('a');
  });
  it('no distance limit: a 400 mi dealer is picked when it is the next eligible', () => {
    const r = run([dealer('a', 5), dealer('far', 400)], { open: { a: 4 } });
    expect(r).toMatchObject({ key: 'far', status: 'picked' });
    expect(r.miles).toBeGreaterThan(390);
  });
  it('only the closest two with room are compared (no chains)', () => {
    const r = run([dealer('a', 5), dealer('b', 9), dealer('c', 12)], { open: { a: 3, b: 3, c: 0 } });
    expect(r.key).toBe('a');
  });
  it('thresholds come from settings (capacity, lessBy)', () => {
    expect(run([dealer('a', 5), dealer('b', 9)], { open: { a: 2 }, settings: { capacity: 2 } }).key).toBe('b');
    expect(run([dealer('a', 5), dealer('b', 9)], { open: { a: 3, b: 2 }, settings: { lessBy: 1 } }).key).toBe('b');
  });
});

describe('pickDealer exclusions', () => {
  it('Off, Do-not-use, locator rating 0 and on-site-only dealers are never picked', () => {
    const c = [dealer('off', 1), dealer('dnu', 2), dealer('r0', 3, { rating: '0' }), dealer('on', 4, { onsiteOnly: true }), dealer('ok', 50)];
    const r = run(c, { flags: { off: { on: false }, dnu: { st: 'dnu' } } });
    expect(r.key).toBe('ok');
    expect(r.removed.map((x) => x.key).sort()).toEqual(['dnu', 'off', 'on', 'r0']);
  });
  it('a make mismatch excludes; "All makes" matches any make; unknown make matches only All makes', () => {
    const c = [dealer('mack', 1, { allMakes: false, makes: ['MACK'] }), dealer('volvo', 5, { allMakes: false, makes: ['VOLVO'] }), dealer('all', 9)];
    expect(run(c, { unit: { make: 'VOLVO' } }).key).toBe('volvo');
    expect(run(c, { unit: { make: 'KENWORTH' } }).key).toBe('all');
    expect(run(c, { unit: { make: '' } }).key).toBe('all');
  });
  it('make aliases: a Kenworth unit matches PACCAR dealers, a Peterbilt unit does not match a Kenworth-only dealer', () => {
    const pac = dealer('pac', 1, { allMakes: false, makes: ['PACCAR'] });
    const ken = dealer('ken', 1, { allMakes: false, makes: ['KENWORTH'] });
    expect(run([pac], { unit: { make: 'KENWORTH' } }).key).toBe('pac');
    expect(run([ken], { unit: { make: 'PETERBILT' } }).status).toBe('needs_review');
  });
  it('unit type: a dealer with a non-empty list must include it; empty takes all', () => {
    const c = [dealer('tractorOnly', 1, { unitTypes: ['tractor'] }), dealer('any', 9)];
    expect(run(c, { unit: { type: 'trailer' } }).key).toBe('any');
    expect(run(c, { unit: { type: 'tractor' } }).key).toBe('tractorOnly');
  });
  it('exclude removes the site primary and rejecting vendor dealers', () => {
    const r = run([dealer('prim', 1), dealer('b', 9)], { exclude: ['prim'] });
    expect(r.key).toBe('b');
    expect(r.removed).toContainEqual({ key: 'prim', why: 'primary vendor (already rejected)' });
  });
  it('a dealer without a valid geo cannot be picked', () => {
    expect(run([dealer('x', 1, { geo: null }), dealer('y', 5)]).key).toBe('y');
  });
});

describe('pickDealer fuel', () => {
  const cng = (k, mi) => dealer(k, mi, { tags: ['cng'] });
  it('a CNG unit excludes non-CNG dealers', () => {
    expect(run([dealer('d', 1), cng('c', 20)], { unit: { fuel: 'cng' } }).key).toBe('c');
  });
  it('a CNG unit with no CNG dealer: no pick, "no CNG dealer in range"', () => {
    const r = run([dealer('d', 1)], { unit: { fuel: 'cng' } });
    expect(r).toMatchObject({ status: 'needs_review', key: null, reasonCode: 'NO_CNG_DEALER', reason: 'needs review: no CNG dealer in range' });
  });
  it('a diesel unit accepts CNG and non-CNG dealers', () => {
    expect(run([dealer('d', 1), cng('c', 2)], { unit: { fuel: 'diesel' } }).key).toBe('d');
  });
  it('an unknown-fuel unit behaves like CNG, with the context note', () => {
    const ok = run([dealer('d', 1), cng('c', 20)], { unit: { fuel: 'unknown' } });
    expect(ok.key).toBe('c');
    expect(ok.notes).toContain('fuel type unknown, CNG dealer required to be safe');
    const none = run([dealer('d', 1)], { unit: { fuel: 'unknown' } });
    expect(none).toMatchObject({ reasonCode: 'FUEL_UNKNOWN_NO_CNG', reason: 'needs review: fuel type unknown, no CNG dealer' });
  });
  it('EV and garbage fuel values are treated as unknown', () => {
    expect(run([dealer('d', 1)], { unit: { fuel: 'ev' } }).reasonCode).toBe('FUEL_UNKNOWN_NO_CNG');
    expect(run([dealer('d', 1)], { unit: { fuel: 7 } }).reasonCode).toBe('FUEL_UNKNOWN_NO_CNG');
  });
});

describe('pickDealer last resort and fallbacks', () => {
  it('a Last-resort dealer is used only when no normal dealer has room', () => {
    const c = [dealer('last', 1), dealer('norm', 30)];
    expect(run(c, { flags: { last: { st: 'last' } } }).key).toBe('norm');
    const r = run(c, { flags: { last: { st: 'last' } }, open: { norm: 4 } });
    expect(r).toMatchObject({ key: 'last', usedLastResort: true, status: 'picked' });
    expect(r.reason).toContain('last resort');
  });
  it('a 1-star dealer is treated like Last resort', () => {
    const c = [dealer('one', 1), dealer('norm', 30)];
    expect(run(c, { flags: { one: { stars: 1 } } }).key).toBe('norm');
    expect(run(c, { flags: { one: { stars: 1 } }, open: { norm: 9 } }).usedLastResort).toBe(true);
  });
  it('everything full falls back to the nearest dealer as needs review', () => {
    const r = run([dealer('a', 5), dealer('b', 9)], { open: { a: 5, b: 6 } });
    expect(r).toMatchObject({ status: 'needs_review', key: 'a', reasonCode: 'ALL_FULL', fallbackNearest: true, reason: 'needs review: all dealers busy / none found' });
  });
  it('the fallback never relaxes make, type or CNG filters', () => {
    const r = run([dealer('m', 5, { allMakes: false, makes: ['MACK'] })], { open: { m: 9 } });
    expect(r).toMatchObject({ status: 'needs_review', key: null, reasonCode: 'NONE_FOUND' });
  });
  it('no candidates is needs review NONE_FOUND', () => {
    expect(run([])).toMatchObject({ status: 'needs_review', key: null, reasonCode: 'NONE_FOUND' });
  });
  it('unavailable counts add a note and nobody is full', () => {
    const r = run([dealer('a', 5)], { openKnown: false });
    expect(r.notes).toContain('open-unit counts unavailable, treated as 0');
  });
});

describe('pickDealer AC-30: stars and integrated tie-break', () => {
  it('rating swap: closest 2 stars vs next 4 stars at equal load picks the next; 3 vs 4 keeps the closest', () => {
    const c = [dealer('a', 5), dealer('b', 9)];
    const r = run(c, { flags: { a: { stars: 2 }, b: { stars: 4 } } });
    expect(r).toMatchObject({ key: 'b', decidedBy: 'rating' });
    expect(r.reason).toContain('rated \u2605\u2605');
    expect(run(c, { flags: { b: { stars: 4 } } }).key).toBe('a');
  });
  it('load and rating are an OR; both is reported as both', () => {
    const c = [dealer('a', 5), dealer('b', 9)];
    expect(run(c, { open: { a: 3, b: 0 }, flags: { a: { stars: 4 }, b: { stars: 2 } } })).toMatchObject({ key: 'b', decidedBy: 'load' });
    expect(run(c, { open: { a: 3, b: 0 }, flags: { a: { stars: 2 }, b: { stars: 4 } } })).toMatchObject({ key: 'b', decidedBy: 'both' });
  });
  it('unrated counts as 3 stars and the reason says so', () => {
    const r = run([dealer('a', 5)]);
    expect(r.stars).toBe(3);
    expect(r.reason).toContain('\u2605\u2605\u2605 (unrated)');
    expect(run([dealer('a', 5)], { flags: { a: { stars: 5 } } }).reason).toContain('\u2605\u2605\u2605\u2605\u2605');
  });
  it('integrated tie-break: equal load and stars within 5 mi moves the Reach dealer ahead', () => {
    const c = [dealer('plain', 5), dealer('reach', 8, { integrated: true })];
    const r = run(c);
    expect(r).toMatchObject({ key: 'reach', tieBreak: true });
    expect(r.tiedWith.key).toBe('plain');
    expect(r.reason).toContain('integrated tie-break');
  });
  it('no tie-break advantage for a non-Reach method (decisiv/dtna are not integrated)', () => {
    expect(run([dealer('plain', 5), dealer('dec', 8, { integrated: false })]).key).toBe('plain');
  });
  it('6 miles apart, different load, or different rating: no tie-break', () => {
    expect(run([dealer('plain', 5), dealer('reach', 11.5, { integrated: true })]).key).toBe('plain');
    expect(run([dealer('plain', 5), dealer('reach', 8, { integrated: true })], { open: { plain: 1 } }).key).toBe('plain');
    expect(run([dealer('plain', 5), dealer('reach', 8, { integrated: true })], { flags: { reach: { stars: 4 } } }).key).toBe('plain');
  });
  it('the tie-break window is a setting', () => {
    const c = [dealer('plain', 5), dealer('reach', 12, { integrated: true })];
    expect(run(c, { settings: { tieMi: 10 } }).key).toBe('reach');
  });
});

describe('pickDealer override (5.6)', () => {
  it('your pick wins, ignoring capacity, distance and Reach', () => {
    const r = run([dealer('a', 1), dealer('mine', 200)], { override: 'mine', open: { mine: 9 } });
    expect(r).toMatchObject({ status: 'picked', key: 'mine', reasonCode: 'OVERRIDE' });
    expect(r.notes).toContain('your pick (overrides autopilot)');
    expect(r.reason.startsWith('your pick')).toBe(true);
  });
  it('a Do-not-use override falls back to the rule; a non-CNG override for a CNG unit is refused', () => {
    const r = run([dealer('a', 1), dealer('mine', 2)], { override: 'mine', flags: { mine: { st: 'dnu' } } });
    expect(r.key).toBe('a');
    expect(r.notes.join(' ')).toContain('your pick is not usable');
    const c = run([dealer('x', 1, { tags: ['cng'] }), dealer('mine', 2)], { override: 'mine', unit: { fuel: 'cng' } });
    expect(c.key).toBe('x');
    expect(c.notes.join(' ')).toContain('not a CNG dealer');
  });
});

describe('pickDealer purity (AC-8)', () => {
  it('same input gives the same output and frozen input is accepted', () => {
    const c = [dealer('a', 5), dealer('b', 9)];
    const input = { unit: { id: 'T', make: 'VOLVO', type: 'tractor', fuel: 'diesel' }, origin: ORIGIN, candidates: c, open: { a: 3 }, openKnown: true, flags: { a: { stars: 2 } }, exclude: [], settings: {}, override: null };
    const deepFreeze = (o) => { Object.values(o).forEach((v) => { if (v && typeof v === 'object') deepFreeze(v); }); return Object.freeze(o); };
    const before = JSON.stringify(input);
    deepFreeze(input);
    const a = pickDealer(input);
    const b = pickDealer(input);
    expect(a).toEqual(b);
    expect(JSON.stringify(input)).toBe(before);
  });
  it('invalid input returns needs_review instead of throwing', () => {
    for (const bad of [null, 5, {}, { unit: {}, origin: { lat: 'x', lng: 1 }, candidates: [] }, { unit: {}, origin: ORIGIN, candidates: 'no' }]) {
      expect(pickDealer(bad)).toMatchObject({ status: 'needs_review', key: null, reasonCode: 'NONE_FOUND' });
    }
  });
  it('the file has no require, no clock, no random, no IO and no FORBIDDEN_RE token', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/autopilot/dealer-pick.js'), 'utf8');
    expect(src).not.toMatch(/\brequire\b/);
    expect(src).not.toMatch(/Date\.|Math\.random|\bfetch\(|process\.|\bfs\./);
    const FORBIDDEN_RE = new RegExp([
      'apiPost', 'apiPut', 'createWorkOrder', 'updateWork', 'updateEscalations', '_commitApproved', 'slack_send',
      'owa-mailer', 'email_sender', 'write-gate', '/writes/', 'fas/executor', 'sharepoint_push', 'sp_sheet_transport',
      'dtna/writes', 'dtna/auto', 'aperia/client', 'comment-draft', 'setLifecycle', 'lifecycle_change\\(',
      'chat\\.postMessage', 'runMwinit', 'ensureHealthy', 'backgroundLogin', 'openLoginWindow', 'ensureContext',
      'reauth\\(', 'pullIfStale', 'lookupUnit', 'buildIndex', 'getVehicle', 'listIssues', 'bulkLookup', 'fleetTires',
      'evaluateInPage', 'withWindow', 'BrowserWindow', 'openPage', 'method:\\s*[\'"](POST|PUT|PATCH|DELETE)',
    ].join('|'));
    expect(src.match(FORBIDDEN_RE)).toBeNull();
  });
});

describe('real locator records through the rule (Hodgkins fixture)', () => {
  it('Cummins - Hodgkins (rating 0, no make) can never be picked, whatever the unit make', () => {
    const v = validateData(rawData({ filler: 0 })).data;
    const cands = v.dealers.filter((d) => d.geo).map((d) => ({
      key: d.key, name: d.name, geo: d.geo, city: d.city, state: d.state, address: d.address, phone: d.phone, poc: d.poc,
      rating: d.rating, tags: d.tags, unitTypes: d.unitTypes, makes: d.makes, allMakes: d.allMakes, onsiteOnly: d.onsiteOnly, pref: null, integrated: false,
    }));
    const r = pickDealer({ unit: { id: 'T', make: 'KENWORTH', type: 'tractor', fuel: 'cng' }, origin: { lat: 41.78, lng: -87.84 }, candidates: cands, open: {}, openKnown: true, flags: {}, exclude: [], settings: {}, override: null });
    expect(r.key).not.toBe('cummins hodgkins');
    expect(r.removed).toContainEqual({ key: 'cummins hodgkins', why: 'locator: Do Not Use' });
  });
});
