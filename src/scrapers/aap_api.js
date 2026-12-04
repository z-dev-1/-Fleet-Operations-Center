'use strict';
/**
 * aap_api.js — Direct Relay Garage / AAP JSON API client (no page scraping).
 *
 * Talks to AAP's REST API the same way the AAP web app does, over the app's
 * existing Midway session. This is the API path that sidesteps the fragile
 * BrowserWindow page-scrape for Relay unit detail.
 *
 * ENDPOINTS (host: https://aap-na.corp.amazon.com):
 *   POST /api/v1/serviceaggregates/search        bulk search (paginated list)
 *   GET  /api/v1/serviceaggregates/{serviceId}   full service + comments + estimates
 *   GET  /api/v1/assets/{aaid}                    full asset (VIN, model, odometer, GPS)
 *   GET  /api/v1/servicemoves/{serviceAggregateId}   moves for one service (keyed by service id)
 *   GET  /api/v1/assets/{aaid}/maintenance           PM status per type (last/next due)
 *   GET  /api/v1/assets/{aaid}/serviceEvents         PM event history
 *   GET  /api/v2/dvir/{aaid}?startDate&endDate&openIssuesOnly  DVIR components/items
 *   GET  /api/v1/avmCodes/                         all L1/L2/L3 codes + reasons
 *   GET  /api/v1/user/details                      current user info
 *
 * AUTH MODEL:
 *   GET  → Midway cookies only (no extra header).
 *   POST → requires the per-session `anti-csrftoken-a2z` header, which the AAP
 *          web app mints in memory and attaches only inside its own XHRs. We
 *          open ONE authenticated AAP page, hook XHR to capture the live token,
 *          and run all GET/POST calls INSIDE that page context (so cookies +
 *          the captured token ride along exactly like the real app).
 *
 * The window is opened per-session (lazy), kept warm briefly, and torn down
 * when idle. All requests are serialized through it.
 */

// Stage 10: the browser is now obtained through browser_provider, which picks
// Electron (laptop, has a display) or headless Playwright (DevSpace standby,
// seeds ~/.midway/cookie). The token-capture + XHR-in-page logic below is
// engine-agnostic — it only needs a page with evaluate()/url()/close().
let provider = require('./browser_provider');   // `let` only for _setProviderForTest
const logger = require('../utils/logger')('aap-api');

// auth.propagation (default OFF): real AAP traffic is the auth evidence. The
// reporter is resolved lazily, is a no-op with the flag off, and swallows all
// errors. It only records state (never awaits recovery), so calling it inside
// _withLock cannot deadlock the lock.
let _authReporter = null;   // test seam (_setAuthReporterForTest)
function _reportAuth(o) {
  try {
    const ar = _authReporter || require('../auth/auth-report');
    if (!ar || !ar.isEnabled()) return;
    ar.report(o);
  } catch (_) {}
}
function _setProviderForTest(p) { provider = p || require('./browser_provider'); }
function _setAuthReporterForTest(ar) { _authReporter = ar || null; }

// AAP call counters (read by src/health/fleet-freshness.js). Counted only in
// the _request / evaluateInPage lock callbacks; the timeout logic is unchanged.
let _callStats = { timeouts: 0, consecutiveTimeouts: 0, lastTimeoutAt: null, lastOkAt: null };
function _noteTimeout() {
  _callStats.timeouts++;
  _callStats.consecutiveTimeouts++;
  _callStats.lastTimeoutAt = Date.now();
}
function _noteCallOk() {
  _callStats.consecutiveTimeouts = 0;
  _callStats.lastOkAt = Date.now();
}
function getCallStats() { return Object.assign({}, _callStats); }
function _resetCallStatsForTest() {
  _callStats = { timeouts: 0, consecutiveTimeouts: 0, lastTimeoutAt: null, lastOkAt: null };
}

const AAP_ORIGIN = 'https://aap-na.corp.amazon.com';
// A lightweight AAP page that authenticates + fires token-bearing XHRs on load.
// Reuse the WR page the long-dwell fetch already proved mints the token.
const TOKEN_PAGE_URL = AAP_ORIGIN + '/v2/page/817ca098-8441-4329-a71e-6768f9d7e6c5?tab=Unplanned';

const WARM_IDLE_MS   = 3 * 60 * 1000;   // tear the window down after 3 min idle
const PAGE_LOAD_MS   = 45000;           // budget for the page to auth + settle
const TOKEN_WAIT_MS  = 10000;           // how long to wait for a token on load
// Hard caps on every page.evaluate. executeJavaScript can stay pending forever
// (e.g. the SPA re-navigates mid-evaluate), which would hold _lock and wedge
// every AAP caller. XHR_TIMEOUT_MS < EVAL_REQUEST_MS so a stalled request
// normally settles in-page first; the outer cap fires only if the page is dead.
const EVAL_HOOK_MS    = 20000;          // hook install + token wait evaluates
const EVAL_REQUEST_MS = 60000;          // request / generic in-page evaluates
const XHR_TIMEOUT_MS  = 45000;          // in-page xhr.timeout

const _isSSO = (u) => /midway-auth\.amazon\.com|\/SSO\/redirect/i.test(u || '');

// Read a WO's status tolerant of the API's shapes. CONFIRMED (2026-10-16): the
// live shape nests it under status.description.{value,displayText} (status.type
// is "Alert" for cancelled). Older code read status.value/displayText directly,
// which returned '' for every WO — so cancelled WOs were mis-classified as open.
function _woStatusStr(wo) {
  const s = (wo && wo.status) || {};
  const d = s.description || s;
  return String(d.value || d.displayText || '');
}
function _woIsCancelled(wo) {
  return /cancel/i.test(_woStatusStr(wo));
}

let _page = null;          // provider page: { evaluate, url, close, engine }
let _token = null;
let _warmTimer = null;
let _lock = Promise.resolve();

// Serialize access to the single warm window.
function _withLock(fn) {
  const next = _lock.then(fn, fn);
  _lock = next.then(() => {}, () => {});
  return next;
}

function _scheduleTeardown() {
  if (_warmTimer) clearTimeout(_warmTimer);
  _warmTimer = setTimeout(() => dispose(), WARM_IDLE_MS);
  if (_warmTimer.unref) _warmTimer.unref();
}

function dispose() {
  if (_warmTimer) { clearTimeout(_warmTimer); _warmTimer = null; }
  try { if (_page) _page.close(); } catch (_) {}
  _page = null;
  _token = null;
  // Release the shared headless Playwright browser (no-op on the Electron path,
  // where openPage creates a per-call BrowserWindow that _page.close() destroys).
  try { if (provider.kind() === 'playwright') provider.shutdown(); } catch (_) {}
}

// Race page.evaluate against a timer. On timeout, tear the window down and
// reject with AAP_API_TIMEOUT so the _withLock callback rejects and the lock is
// released. The abandoned evaluate is not cancelled, only orphaned. This is a
// NON-auth failure: callers must not report it through _reportAuth, and the
// message must not match the "session expired/rejected" auth patterns.
function _evalWithTimeout(page, script, ms) {
  let timer = null;
  const evalP = Promise.resolve().then(() => page.evaluate(script));
  evalP.catch(() => {});   // a late rejection after the race is lost is ignored
  const timeoutP = new Promise((_, reject) => {
    timer = setTimeout(() => {
      dispose();
      reject(Object.assign(new Error('AAP page evaluate timed out after ' + ms + 'ms'),
        { code: 'AAP_API_TIMEOUT' }));
    }, ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([evalP, timeoutP]).finally(() => clearTimeout(timer));
}

// In-page bootstrap: hook XHR.setRequestHeader to capture the live
// anti-csrftoken-a2z the AAP app attaches to its own calls. Installed once per
// window load. Stores the token on window.__aapToken so our request runner can
// read it synchronously.
const _HOOK_SCRIPT = `(function () {
  if (window.__aapHookInstalled) return window.__aapToken || null;
  window.__aapHookInstalled = true;
  window.__aapToken = window.__aapToken || null;
  try {
    var RS = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
      try { if (/csrftoken-a2z/i.test(k) && v) { window.__aapToken = v; } } catch (e) {}
      return RS.apply(this, arguments);
    };
  } catch (e) {}
  return window.__aapToken;
})();`;

// Wait (in-page) until a token has been captured, up to ms. Returns the token or null.
function _waitTokenScript(ms) {
  return `(async function () {
    var deadline = Date.now() + ${ms};
    while (!window.__aapToken && Date.now() < deadline) {
      await new Promise(function (r) { setTimeout(r, 150); });
    }
    return window.__aapToken || null;
  })();`;
}

// Ensure a warm, authenticated AAP page exists with the token captured. The
// page is obtained from browser_provider (Electron window on the laptop; a
// headless Playwright context on the DevSpace). Cookie seeding happens INSIDE
// the provider per-engine (Electron injects into session.defaultSession;
// Playwright seeds ~/.midway/cookie into the context), so there's no engine
// branching here — the token-capture + XHR logic is identical on both.
async function _ensureWindow() {
  if (_page && _token) { _scheduleTeardown(); return _page; }
  if (_page) { try { _page.close(); } catch (_) {} _page = null; }

  let page;
  try {
    page = await provider.openPage(TOKEN_PAGE_URL, { loadMs: PAGE_LOAD_MS });
  } catch (e) {
    dispose();
    // Normalize provider errors to the codes callers already handle.
    if (e && e.code === 'MIDWAY_SESSION_INVALID') {
      // Failure only: landing on AAP is not proof the API accepts the session.
      _reportAuth({ ok: false, err: { code: 'MIDWAY_SESSION_INVALID' }, source: 'aap-api' });
      throw Object.assign(new Error(
        'AAP session expired (Midway/AEA). ' +
        (provider.kind() === 'playwright' ? 'Run mwinit -o on this host, then retry.'
                                          : 'Open the main window to re-authenticate, then retry.')),
        { code: 'MIDWAY_SESSION_INVALID' });
    }
    throw Object.assign(new Error('AAP API page failed to load: ' + (e && e.message)),
      { code: 'AAP_API_LOAD_FAILED' });
  }
  _page = page;

  // Install the XHR hook + wait briefly for a token-bearing XHR to fire. The
  // page already loaded authenticated (provider rejected on an SSO bounce).
  try {
    await _evalWithTimeout(page, _HOOK_SCRIPT, EVAL_HOOK_MS);
    const tok = await _evalWithTimeout(page, _waitTokenScript(TOKEN_WAIT_MS), EVAL_HOOK_MS);
    _token = tok || null;   // may be null for pure-GET usage; POST re-checks
  } catch (e) {
    dispose();
    if (e && e.code === 'AAP_API_TIMEOUT') throw e;
    throw Object.assign(new Error('AAP API token capture failed: ' + (e && e.message)),
      { code: 'AAP_API_LOAD_FAILED' });
  }

  _scheduleTeardown();
  return _page;
}

// Run a single HTTP request INSIDE the authenticated AAP page (so cookies + the
// captured token ride along). GET needs no token; POST attaches the a2z token.
function _requestScript(method, url, bodyLiteral) {
  const m = method.toUpperCase();
  const isPost = m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE';
  return `(async function () {
    var token = window.__aapToken || null;
    ${isPost ? `if (!token) {
      // Try a short wait in case a token-bearing XHR is still in flight.
      var dl = Date.now() + 4000;
      while (!window.__aapToken && Date.now() < dl) { await new Promise(function(r){setTimeout(r,150);}); }
      token = window.__aapToken || null;
      if (!token) return { ok: false, status: 0, error: 'no-csrf-token' };
    }` : ''}
    return await new Promise(function (resolve) {
      try {
        var xhr = new XMLHttpRequest();
        xhr.open(${JSON.stringify(m)}, ${JSON.stringify(url)}, true);
        xhr.setRequestHeader('Accept', 'application/json, text/plain, */*');
        ${isPost ? `xhr.setRequestHeader('Content-Type', 'application/json;charset=utf-8');
        xhr.setRequestHeader('anti-csrftoken-a2z', token);` : ''}
        xhr.withCredentials = true;
        xhr.timeout = ${XHR_TIMEOUT_MS};
        xhr.onreadystatechange = function () {
          if (xhr.readyState === 4) {
            var txt = xhr.responseText || '';
            var json = null;
            try { json = JSON.parse(txt); } catch (e) {}
            // Status 0 at readyState 4: no readable response (blocked, reset or a
            // cross-origin redirect). This fires before onerror/ontimeout, so mark it here.
            if (xhr.status === 0) { resolve({ ok: false, status: 0, transport: true, responseURL: xhr.responseURL || '' }); return; }
            var okStatus = xhr.status >= 200 && xhr.status < 300;
            // On error, always include the FULL raw body (not just when json is
            // null) so structured error detail (errors[], cause, fieldName)
            // isn't lost behind a generic top-level message.
            resolve({ ok: okStatus, status: xhr.status, json: json, text: (json && okStatus) ? null : txt.slice(0, 4000) });
          }
        };
        xhr.onerror = function () { resolve({ ok: false, status: 0, netErr: true }); };
        xhr.ontimeout = function () { resolve({ ok: false, status: 0, timeout: true }); };
        ${isPost ? `xhr.send(${bodyLiteral});` : 'xhr.send();'}
      } catch (e) { resolve({ ok: false, status: -1, error: e.message }); }
    });
  })();`;
}

// Warm-only mode (fleet-autopilot): reuse the existing page only. Never opens a
// page or window and never starts a sign-in.
function _warmPageOrThrow() {
  if (_page && _token) return _page;
  throw Object.assign(new Error('AAP page is not warm'), { code: 'AAP_NOT_WARM' });
}

// opts.warmOnly (fleet-autopilot): use the already-warm page or throw
// AAP_NOT_WARM; never report auth outcomes and never move the call counters.
async function _request(method, path, body, opts) {
  const warm = !!(opts && opts.warmOnly);
  return _withLock(async () => {
    try {
      const page = warm ? _warmPageOrThrow() : await _ensureWindow();
      const url = path.startsWith('http') ? path : (AAP_ORIGIN + path);
      const bodyLiteral = body != null ? JSON.stringify(JSON.stringify(body)) : 'null';
      const script = _requestScript(method, url, bodyLiteral);
      const r = await _evalWithTimeout(page, script, EVAL_REQUEST_MS);
      _scheduleTeardown();
      if (!r || !r.ok) {
        // Surface the server's error body — AAP returns a JSON error object on 4xx
        // (validation details). We now capture the FULL raw text on error, so
        // prefer that (it carries errors[]/cause detail a top-level message hides).
        let detail = (r && r.text) || '';
        if (!detail && r && r.json) { try { detail = JSON.stringify(r.json); } catch (_) {} }
        if (!detail && r && r.error) detail = r.error;
        if (!detail && r && r.timeout) detail = 'request timed out';
        if (!detail) detail = 'HTTP ' + (r && r.status);
        // A 401/403 or an SSO redirect body means the session lapsed mid-call.
        if (r && (r.status === 401 || r.status === 403)) {
          if (!warm) _reportAuth({ ok: false, err: { code: 'MIDWAY_SESSION_INVALID' }, source: 'aap-api' });
          throw Object.assign(new Error('AAP API ' + r.status + ' (session rejected)'), { code: 'MIDWAY_SESSION_INVALID' });
        }
        if (r && r.timeout && !warm) _noteTimeout();
        // Same code (AAP_API_ERROR): _validateAssetFleetIds keys on it to drop a failing id.
        if (r && r.transport) {
          const p = String(path).replace(/^https?:\/\/[^/]+/, '').split('?')[0];
          throw Object.assign(new Error('AAP returned no response for ' + String(method).toUpperCase() + ' ' + p +
            ' (blocked or redirected) - reads are working, so this is not a VPN or sign-in problem.'), { code: 'AAP_API_ERROR', status: 0 });
        }
        throw Object.assign(new Error('AAP API ' + (r && r.status) + ': ' + detail), { code: 'AAP_API_ERROR', status: r && r.status });
      }
      if (!warm) {
        _reportAuth({ ok: true, source: 'aap-api' });
        _noteCallOk();
      }
      return r.json;
    } catch (e) {
      if (e && e.code === 'AAP_API_TIMEOUT' && !warm) _noteTimeout();
      throw e;
    }
  });
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * evaluateInPage(script) -> result of running `script` inside the app's warm,
 * authenticated AAP page (the same live session every AAP API call uses,
 * kept fresh by the AEA keepalive + auth supervisor). Serialized through the
 * same lock. Used by rca/midway_token.js to mint the aap-na Midway id_token
 * exactly as AAP's own page does, instead of from the cookie file.
 */
async function evaluateInPage(script) {
  return _withLock(async () => {
    try {
      const page = await _ensureWindow();
      const r = await _evalWithTimeout(page, script, EVAL_REQUEST_MS);
      _scheduleTeardown();
      return r;
    } catch (e) {
      if (e && e.code === 'AAP_API_TIMEOUT') _noteTimeout();
      throw e;
    }
  });
}

function apiGet(path)        { return _request('GET',  path, null); }
function apiPost(path, body) { return _request('POST', path, body); }
function apiPut(path, body)  { return _request('PUT',  path, body); }

// Endpoint 1: paginated bulk WORK-ORDER search (serviceaggregates). Returns the
// raw response (caller reads the list + pagination). The endpoint 500s on a
// bare/partial body — it needs the FULL filter schema. We default to the proven
// DEFAULT_SEARCH_REQUEST captured from the real AAP export (same body the
// long-dwell CSV fetch uses) and shallow-merge any caller overrides on top.
// opts.filters: optional server-side filters (aap_search_filters.SEARCH_FILTER_KEYS),
// merged last only when they carry a value; none -> byte-identical body.
function _searchBody(searchRequest, filters) {
  let base;
  try { base = require('./aap_longdwell').DEFAULT_SEARCH_REQUEST; } catch (_) { base = {}; }
  return Object.assign({}, base, searchRequest || {}, require('./aap_search_filters').cleanSearchFilters(filters));
}
// KNOWN-GOOD asset-search fleet ids: exactly the 8 UUIDs pinned in
// DEFAULT_ASSET_SEARCH_REQUEST.fleetIds (aap_longdwell.js) before the
// 2026-11-18 fleet-scope change. buildFleetDataset falls back to this list when
// no configured asset fleet id passes getFleet validation. Never add a guessed id here: AAP
// rejects the WHOLE search (404 FleetNotFoundException) if any id is unknown.
// 817ca098-… is an AAP page/view id (the /v2/page/<id> URL), not a fleet id.
// 9bf5bae8-… (WO list only) is left out: nothing shows it is valid on the asset endpoint.
const ASSET_FALLBACK_FLEET_IDS = Object.freeze([
  '0bb2e249-fd34-437f-83af-d1d69150558b',
  '0f454f75-1e45-475f-8d8b-2334ade1f6f1',
  '5c19cdf7-ce2f-4593-a37a-3fe5d506e120',
  '7de393df-74e1-45af-9650-560ba008bc65',
  'b84ddc20-589c-4330-af67-3d38f89e28af',
  'b9e02fc4-2b9f-4a70-ac7c-76b30a33bcbe',
  'ba97eda1-cb03-446e-a907-474084194777',
  'daa83ad7-5d8f-43a4-ba9c-76c643e45e1e',
]);
// ATS NA Tractor: the AAP fleet of new-delivery tractors such as AMZ503669
// (fleetId read live from GET /api/v1/assets/<aaid>, 2026-11-18).
const ATS_NA_TRACTOR_FLEET_ID = 'ba97eda1-cb03-446e-a907-474084194777';
// Default for settings.assetFleetIds: the original 8 plus ATS NA Tractor
// (deduped). buildFleetDataset validates every id with getFleet() first.
const DEFAULT_ASSET_FLEET_IDS = Object.freeze([...new Set(ASSET_FALLBACK_FLEET_IDS.concat([ATS_NA_TRACTOR_FLEET_ID]))]);

// Keep only fleet ids that AAP knows. One unknown id makes AAP reject the whole
// asset search (404 FleetNotFoundException), so each id is checked with
// getFleet() and any id that answers with an AAP_API_ERROR is dropped. Auth
// errors and timeouts are rethrown (same rule as the asset search). If no id
// survives, the original 8 are used.
async function _validateAssetFleetIds(ids) {
  const used = [];
  const dropped = [];
  for (const id of ids) {
    try {
      await getFleet(id);
      used.push(id);
    } catch (e) {
      if (!e || e.code !== 'AAP_API_ERROR') throw e;
      dropped.push(id);
      logger.warn('buildFleetDataset: dropping asset fleet id ' + id + ' (getFleet failed: ' + e.message + ')');
    }
  }
  if (!used.length) {
    logger.warn('buildFleetDataset: no asset fleet id passed validation — using the original 8');
    return { used: ASSET_FALLBACK_FLEET_IDS.slice(), dropped };
  }
  return { used, dropped };
}

// Max getAsset lookups per refresh for fleet discovery.
const FLEET_DISCOVERY_CAP = 25;

// Append newly discovered asset fleet ids to settings.assetFleetIds through the
// store's read-modify-write (other settings keys untouched). When the setting
// is not set yet, the defaults are written first so they stay in the list.
function _persistDiscoveredFleetIds(newIds) {
  try {
    require('../store').update('settings', (s) => {
      const cur = (s && typeof s === 'object') ? s : {};
      const base = (Array.isArray(cur.assetFleetIds) && cur.assetFleetIds.length)
        ? cur.assetFleetIds : DEFAULT_ASSET_FLEET_IDS.slice();
      const out = base.slice();
      for (const id of newIds) if (!out.includes(id)) out.push(id);
      return Object.assign({}, cur, { assetFleetIds: out });
    }, {});
    logger.info('buildFleetDataset: saved discovered asset fleet ids to settings.assetFleetIds [' + newIds.join(',') + ']');
  } catch (e) {
    logger.warn('buildFleetDataset: could not save discovered asset fleet ids (' + e.message + ') — they will be rediscovered next refresh');
  }
}

// Fleet discovery (additive, never throws). AAIDs that have an in-scope WO
// (woByAaid) but are missing from the asset search (assetByAaid) are looked up
// with getAsset (bounded by `cap`) to read asset.fleetId. New fleet ids are
// validated with getFleet; if any pass, ONE more asset pass runs with the union
// and only assets not already present are added to assetByAaid (mutated in
// place). On a second-pass error the first-pass fleet is kept unchanged. The
// new ids are saved to settings only after the second pass succeeds.
async function _discoverAssetFleets({ woByAaid, assetByAaid, assetFleetIds, assetPass, cap }) {
  const limit = (cap != null) ? cap : FLEET_DISCOVERY_CAP;
  const missing = [...woByAaid.keys()].filter((aaid) => !assetByAaid.has(aaid));
  if (!missing.length) return { missing: 0, discovered: [], kept: [], added: 0 };
  const lookups = missing.slice(0, limit);
  if (missing.length > lookups.length) {
    logger.warn('buildFleetDataset: fleet discovery capped at ' + limit + ' getAsset lookups; skipped ' + (missing.length - lookups.length) + ' missing AAIDs');
  }
  const known = new Set(assetFleetIds);
  const discovered = [];
  for (const aaid of lookups) {
    try {
      const a = await getAsset(aaid);
      const fid = a && String((a.asset || a).fleetId || '').trim();
      if (fid && !known.has(fid)) { known.add(fid); discovered.push(fid); }
    } catch (e) {
      logger.warn('buildFleetDataset: fleet discovery getAsset(' + aaid + ') failed: ' + (e && e.message));
      if (e && e.code === 'MIDWAY_SESSION_INVALID') break; // session gone: further lookups would fail too
    }
  }
  const kept = [];
  for (const fid of discovered) {
    try { await getFleet(fid); kept.push(fid); }
    catch (e) { logger.warn('buildFleetDataset: fleet discovery dropping fleet id ' + fid + ' (getFleet failed: ' + (e && e.message) + ')'); }
  }
  let added = 0;
  if (kept.length) {
    try {
      const more = await assetPass(assetFleetIds.concat(kept), { calls: 0 });
      for (const [aaid, a] of more) {
        if (!assetByAaid.has(aaid)) { assetByAaid.set(aaid, a); added++; }
      }
      _persistDiscoveredFleetIds(kept);
    } catch (e) {
      logger.warn('buildFleetDataset: fleet discovery asset pass failed (' + (e && e.message) + ') — keeping the first-pass fleet');
    }
  }
  logger.info('buildFleetDataset: fleet discovery — missing AAIDs ' + missing.length + ' (looked up ' + lookups.length + ')'
    + ', new fleet ids ' + discovered.length + ', validated ' + kept.length + ' [' + kept.join(',') + ']'
    + ', assets added ' + added);
  return { missing: missing.length, discovered, kept, added };
}

function searchServices(searchRequest, opts) {
  return apiPost('/api/v1/serviceaggregates/search', _searchBody(searchRequest, opts && opts.filters));
}

// Endpoint (inventory, v2): paginated bulk ASSET search — 200K+ assets. NOTE:
// this is /api/v2/assets/search (v2), NOT v1 — earlier probes missed it. Uses
// the proven DEFAULT_ASSET_SEARCH_REQUEST body; caller overrides shallow-merge.
function searchAssets(assetSearchRequest) {
  let base;
  try { base = require('./aap_longdwell').DEFAULT_ASSET_SEARCH_REQUEST; } catch (_) { base = {}; }
  const body = Object.assign({}, base, assetSearchRequest || {});
  return apiPost('/api/v2/assets/search', body);
}

// Fleet definitions + lifecycle schemas.
function getFleet(fleetId) {
  return apiGet('/api/v1/fleet/' + encodeURIComponent(fleetId));
}

// Latest known GPS location for an asset. The WR wizard calls this to fill the
// VRE recommendation's currentLocation (real lat/long + reverse-geocoded
// address). VRE's geofence rules depend on real coordinates — a null/zero
// coordinate makes the engine reject the request.
function getLocationLatest(aaid) {
  return apiGet('/api/v1/locationHistories/latest/' + encodeURIComponent(aaid));
}

// ── GPS -> street address (2026-10-29) ───────────────────────────────────────
// AAP's own WR wizard fills the Off Site address by reverse-geocoding the
// unit's GPS through HERE, using the key from /api/v2/mapCredentials (confirmed
// by recording the wizard: On Site -> Off Site populated "90 Shepard Rd,
// Rochester, NY 14624-1148" for B62049). Same lookup here, so the API-created
// WR gets the address of wherever the truck actually is. The key is never logged.
let _mapApiKey = null;
async function _getMapApiKey() {
  if (_mapApiKey) return _mapApiKey;
  let cred = await apiGet('/api/v2/mapCredentials');
  if (typeof cred === 'string') { try { cred = JSON.parse(cred); } catch (_) { cred = null; } }
  const key = cred && (cred.apiKey || cred.apikey);
  if (!key) throw new Error('mapCredentials had no apiKey');
  _mapApiKey = String(key);
  return _mapApiKey;
}

// Map one HERE revgeocode item to the off-site location fields the WR body
// reads. Returns null when the item has no usable street/city.
function _offSiteFromGeocode(item) {
  const a = (item && item.address) || {};
  const street = [a.houseNumber, a.street].filter(Boolean).join(' ').trim();
  if (!street && !a.city) return null;
  return {
    locStreet: street,
    locCity: a.city || '',
    locState: a.stateCode || a.state || '',
    locZip: a.postalCode || '',
    locTimeZone: (item.timeZone && item.timeZone.name) || '',
    locLabel: a.label || item.title || '',
  };
}

// The Amazon yard geofence the truck's live GPS is inside, or null. Exact
// domicile name first (e.g. "ROC5"), then any yard-category geofence
// (SortCenter / Facility / DeliveryStation). Routes, shuttles, regions and
// unnamed/uncategorised fences are not a yard, so they never count.
function _yardGeofenceAtGps(opts) {
  const llRaw = opts && opts.locationLatest;
  const ll = (llRaw && (llRaw.location || llRaw)) || {};
  const list = Array.isArray(ll.geoFences) ? ll.geoFences.filter(Boolean) : [];
  const nm = (g) => String((g && (g.name || g.geofenceName)) || '').trim();
  const dom = String((opts && opts.domicile) || '').trim().toUpperCase();
  const exact = dom && list.find((g) => nm(g).toUpperCase() === dom);
  if (exact) return nm(exact);
  const yard = list.find((g) => /sortcenter|facility|deliverystation|fulfillment|yard/i.test(String((g && g.category) || '')));
  return yard ? nm(yard) : null;
}

async function reverseGeocodeGps(latitude, longitude) {
  const lat = Number(latitude), lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  const key = await _getMapApiKey();
  const { net } = require('electron');
  const url = 'https://revgeocode.search.hereapi.com/v1/revgeocode?apikey=' + encodeURIComponent(key) +
    '&at=' + lat + ',' + lng + '&show=tz';
  const r = await net.fetch(url);
  if (!r.ok) { if (r.status === 401 || r.status === 403) _mapApiKey = null; throw new Error('revgeocode HTTP ' + r.status); }
  const j = await r.json();
  return _offSiteFromGeocode(j && Array.isArray(j.items) ? j.items[0] : null);
}

// Endpoint 2: full service aggregate (comments, estimates, AVM codes).
function getService(serviceId) {
  return apiGet('/api/v1/serviceaggregates/' + encodeURIComponent(serviceId));
}

// fleet-autopilot: same GET as getService, but only on the already-warm page
// (throws AAP_NOT_WARM otherwise). Reports no auth outcome, moves no counters.
function getServiceIfWarm(serviceId) {
  return _request('GET', '/api/v1/serviceaggregates/' + encodeURIComponent(serviceId), null, { warmOnly: true });
}
function isWarm() { return !!(_page && _token); }
// Test seam: set the warm page/token directly (no provider, no window).
function _setWarmForTest(o) {
  _page = (o && o.page) || null;
  _token = (o && o.token) || null;
}

// relay-extract §11.3: module-level timeout (buildFleetDataset keeps its local
// helper). apiGet has no own timeout.
function _withTimeout(p, ms) {
  let t = null;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('detail-timeout')), ms); })])
    .finally(() => { if (t) clearTimeout(t); });
}

// Endpoint 2b: Relay service change history ({serviceChangeLogs: []}).
function getServiceHistory(serviceId) {
  return apiGet('/api/v1/serviceaggregates/' + encodeURIComponent(serviceId) + '/history');
}

// Process cache: serviceId -> {mod, logs}. Max 500 entries (oldest evicted). A hit
// with an equal modified stamp skips the call; an error is cached as logs:null and
// warned once per serviceId per process.
const HISTORY_CACHE_MAX = 500;
const _historyCache = new Map();
const _historyWarned = new Set();
async function _cachedServiceHistory(serviceId, mod) {
  const id = String(serviceId || '');
  if (!id) return null;
  const key = mod != null ? String(mod) : '';
  const hit = _historyCache.get(id);
  if (hit && hit.mod === key) return hit.logs;
  let logs = null;
  try {
    const res = await _withTimeout(getServiceHistory(id), 8000);
    logs = Array.isArray(res && res.serviceChangeLogs) ? res.serviceChangeLogs : (Array.isArray(res) ? res : []);
  } catch (e) {
    if (!_historyWarned.has(id)) {
      _historyWarned.add(id);
      logger.warn('history unavailable ' + id.slice(0, 8) + ': ' + ((e && (e.code || e.status)) || 'error'));
    }
    logs = null;
  }
  _historyCache.delete(id);
  if (_historyCache.size >= HISTORY_CACHE_MAX) _historyCache.delete(_historyCache.keys().next().value);
  _historyCache.set(id, { mod: key, logs });
  return logs;
}
function _resetHistoryCacheForTest() { _historyCache.clear(); _historyWarned.clear(); }

function _extractFlags() {
  try { return require('../config/perf-flags').loadExtract(); } catch (_) { return { enabled: false, aiOutput: false }; }
}

// Endpoint 3: full asset (VIN, model, odometer, GPS).
function getAsset(aaid) {
  return apiGet('/api/v1/assets/' + encodeURIComponent(aaid));
}

// Endpoint 4: service move history, keyed by service id (serviceAggregateId), verified live.
function getServiceMoves(serviceId) {
  return apiGet('/api/v1/servicemoves/' + encodeURIComponent(serviceId));
}

// Endpoint 5: PM status per type (last/next due). The PM event history lives
// at /api/v1/assets/{aaid}/serviceEvents.
function getMaintenanceSchedules(aaid) {
  return apiGet('/api/v1/assets/' + encodeURIComponent(aaid) + '/maintenance');
}

// Endpoint 6: DVIR components/items (v2), optional date window.
function getDvirs(aaid, { startDate, endDate } = {}) {
  return apiGet('/api/v2/dvir/' + encodeURIComponent(aaid) + '?openIssuesOnly=false'
    + (startDate ? '&startDate=' + encodeURIComponent(startDate) : '')
    + (endDate ? '&endDate=' + encodeURIComponent(endDate) : ''));
}

// Endpoint 7: all AVM codes (L1/L2/L3 + reasons). Reference data — cache-worthy.
function getAvmCodes() {
  return apiGet('/api/v1/avmCodes/');
}

// Endpoint 8: current user info. Also a cheap auth probe.
function getUserDetails() {
  return apiGet('/api/v1/user/details');
}

// ── WR WIZARD LIVE LOOKUPS (vendors + category tree) ─────────────────────────
// These power the Create-WR modal's auto-populating dropdowns so vendors +
// categories + sub-categories always match AAP (self-updating). Cached briefly
// so opening the wizard repeatedly is instant; each returns the live data on a
// cache miss. All read-only (GET).

const _wrLookupCache = { vendors: null, avm: {} }; // avm keyed by equipmentType
const _WR_CACHE_MS = 6 * 60 * 60 * 1000; // refresh at most every 6h

// Map an asset's assetType/bodyType to the avmCodes path token. Confirmed:
// box trucks use 'boxTruck'. Tractors use 'tractor' (day-cab + sleeper share
// the tractor code set). Falls back to 'boxTruck' when unknown so the wizard
// always has a usable list.
function avmTypeFor(assetOrType) {
  const a = assetOrType || {};
  const hay = (typeof a === 'string' ? a : [a.assetType, a.bodyType, a.assetDefinitionKey, (a.attributesText && a.attributesText.bodyType)].filter(Boolean).join(' ')).toLowerCase();
  if (/box/.test(hay)) return 'boxTruck';
  if (/tractor|sleeper|day\s*cab|dayCab/.test(hay)) return 'tractor';
  if (/box/.test(hay)) return 'boxTruck';
  return 'boxTruck';
}

/**
 * getVendorConfigs(opts) -> array of vendor configs from AAP (cached).
 * Each: { vendorId, vendorName, uuid, suppliers[], supplierRequired,
 *         enabledFeatures[], wrEnabled }. The live vendor list for the WR modal.
 */
async function getVendorConfigs(opts = {}) {
  const now = Date.now();
  if (!opts.force && _wrLookupCache.vendors && (now - _wrLookupCache.vendors.at) < _WR_CACHE_MS) {
    return _wrLookupCache.vendors.list;
  }
  const raw = await apiGet('/api/v1/vendorConfigsByFilter?tenant=middleMile');
  const arr = Array.isArray(raw) ? raw : (raw && raw.vendorConfigs) || [];
  const list = arr.map((v) => ({
    vendorId: v.vendorId,
    vendorName: v.vendorName || v.vendorId,
    uuid: v.uuid || null,
    suppliers: Array.isArray(v.suppliers) ? v.suppliers : [],
    supplierRequired: !!v.supplierRequired,
    enabledFeatures: Array.isArray(v.enabledFeatures) ? v.enabledFeatures : [],
    // Only vendors enabled for unplanned WR creation should appear in the WR
    // dropdown (skill/eligibility at the vendor level).
    wrEnabled: (Array.isArray(v.enabledFeatures) ? v.enabledFeatures : []).some((f) => /WORK_REQUEST_CREATION|UNPLANNED/.test(String(f))),
  }));
  _wrLookupCache.vendors = { list, at: now };
  return list;
}

/**
 * getAvmTree(equipmentType, opts) -> {
 *   l1: [{code,displayName}],
 *   l2ByParent: { L1CODE: [{code,displayName}] },
 *   l3ByParent: { L2CODE: [{code,displayName}] },
 *   reasons: [{code,displayName}]
 * }  (cached per equipmentType). Powers cascading category -> sub-category ->
 * sub-sub-category -> reason-for-repair dropdowns, always current.
 */
async function getAvmTree(equipmentType, opts = {}) {
  const type = equipmentType || 'boxTruck';
  const now = Date.now();
  const cached = _wrLookupCache.avm[type];
  if (!opts.force && cached && (now - cached.at) < _WR_CACHE_MS) return cached.tree;

  const raw = await apiGet('/api/v1/avmCodes/' + encodeURIComponent(type));
  const l1 = (raw && raw.l1Codes || []).map((c) => ({ code: c.code, displayName: c.displayName || c.code }));
  const l2ByParent = {};
  (raw && raw.l2Codes || []).forEach((c) => {
    const item = { code: c.code, displayName: c.displayName || c.code };
    (Array.isArray(c.l1Parents) ? c.l1Parents : []).forEach((p) => { (l2ByParent[p] = l2ByParent[p] || []).push(item); });
  });
  const l3ByParent = {};
  (raw && raw.l3Codes || []).forEach((c) => {
    const item = { code: c.code, displayName: c.displayName || c.code };
    (Array.isArray(c.l2Parents) ? c.l2Parents : []).forEach((p) => { (l3ByParent[p] = l3ByParent[p] || []).push(item); });
  });
  const reasons = (raw && raw.reasonsForRepair || []).map((r) => (typeof r === 'string' ? { code: r, displayName: r } : { code: r.code, displayName: r.displayName || r.code }));
  const tree = { l1, l2ByParent, l3ByParent, reasons };
  require('./avm-text').rememberTree(type, tree);
  _wrLookupCache.avm[type] = { tree, at: now };
  return tree;
}

// Pull every page of a search (100/page). Returns the concatenated list of
// service aggregates. Caps at maxPages to stay bounded. The exact list/field
// names depend on the response shape — we read common envelope keys and the
// caller can post-process.
async function searchAllPages(baseRequest, opts = {}) {
  const maxPages = opts.maxPages || 50;
  const all = [];
  let page = 1;
  for (; page <= maxPages; page++) {
    const req = Object.assign({}, baseRequest, { page });
    const res = await searchServices(req, { filters: opts.filters });
    // Confirmed list key is `serviceAggregates`; keep fallbacks for safety.
    const list = (res && (res.serviceAggregates || res.results || res.content || res.items || res.data)) || [];
    if (!Array.isArray(list) || list.length === 0) break;
    all.push(...list);
    // Stop when the page returned fewer than a full page (last page).
    if (list.length < (opts.pageSize || 100)) break;
  }
  logger.info('searchAllPages: collected ' + all.length + ' services across ' + (page) + ' page(s)');
  return all;
}

// ── Long Dwell sources via the JSON API (replaces the CSV /download path) ────
// Returns { wrRows, assetRows } as arrays of plain objects keyed by the SAME
// header names the CSV exports use — so ipc/long-dwell-csv.js _mergeToImportPayload
// can consume them unchanged (no CSV parsing, no BrowserWindow, no token capture;
// reuses the already-authenticated API client). WR = the open-WO list (the
// tracker's row driver); asset = fleet master data (site/operator/lifecycle).
async function buildLongDwellSources(opts = {}) {
  const woStatusStr = _woStatusStr;
  // 1) Work orders — the exact DEFAULT_SEARCH_REQUEST filter the CSV export used
  //    (UNPLANNED, open statuses, UNAVAILABLE, DSP-MMBT/vupAfp, the fleet IDs).
  const woList = await searchAllPages(opts.searchRequest || {}, { maxPages: opts.maxPages || 50, filters: opts.filters });
  const _epochIso = (ms) => { const n = Number(ms); if (!n || Number.isNaN(n)) return ''; try { return new Date(n).toISOString(); } catch (_) { return ''; } };
  const wrRows = woList.map((w) => {
    const l1 = []; const l2 = [];
    for (const si of (w.suggestedItems || [])) {
      if (si && si.level1 && !l1.includes(si.level1)) l1.push(si.level1);
      if (si && si.level2 && !l2.includes(si.level2)) l2.push(si.level2);
    }
    return {
      'Equipment ID':             w.assetDisplayName || '',
      'Asset Type':               w.assetType || '',
      'Lifecycle State Reason':   w.lifecycleStateReason || '',
      'Vendor':                   w.vendor || '',
      'Suppliers':                Array.isArray(w.suppliers) ? w.suppliers.join('; ') : (w.suppliers || w.providers || ''),
      'Delay reason codes':       Array.isArray(w.delayReasonCodes) ? w.delayReasonCodes.join('; ') : (w.delayReasonCodes || ''),
      'L1 Area of Concern':       l1.join('; '),
      'L2 Area of Concern':       l2.join('; '),
      'Asset Domicile Site':      w.assetDomicileSite || '',
      'Reported location':        (w.reportedLocation && (w.reportedLocation.geofenceName || w.reportedLocation.code)) || '',
      'Status':                   woStatusStr(w),
      'Expected completed date time': _epochIso(w.expectedCompletedDateTime),
      'Scheduled date time':      _epochIso(w.scheduledDateTime),
      'Actual start date time':   _epochIso(w.actualStartDateTime),
      'Expected start date time': _epochIso(w.expectedStartDateTime),
      'Last modified time':       _epochIso(w.modifiedTimestamp),
    };
  });

  // 2) Asset master data — all tractors/boxTrucks in the configured fleets,
  //    keyed by Equipment ID, for the site/operator/lifecycle join.
  const assetByAaid = new Map();
  const ASSET_FIELDS = ['displayName', 'operator', 'owner', 'domicileSite', 'assetType', 'lifecycleState', 'lifecycleStateReason'];
  for (let page = 0; page < (opts.maxPages || 60); page++) {
    let res;
    try { res = await searchAssets({ from: page * 150, fieldsToReturn: ASSET_FIELDS }); }
    catch (e) { logger.warn('buildLongDwellSources: asset search page ' + page + ' failed: ' + e.message); break; }
    const list = (res && res.assets) || [];
    if (!list.length) break;
    for (const a of list) {
      const aaid = a && a.asset && a.asset.aaid;
      if (aaid && !assetByAaid.has(aaid)) assetByAaid.set(aaid, a);
    }
    if (list.length < 150) break;
  }
  const assetRows = [...assetByAaid.values()].map((a) => {
    const at = (a.asset && a.asset.attributesText) || {};
    const asset = a.asset || {};
    return {
      'Equipment ID':          at.displayName || asset.displayName || '',
      'Domicile site':         at.domicileSite || '',
      'Operator':              at.operator || '',
      'Asset type':            asset.assetType || '',
      'Lifecycle state reason': asset.lifecycleStateReason || at.lifecycleStateReason || '',
    };
  });

  logger.info('buildLongDwellSources: ' + wrRows.length + ' WR rows, ' + assetRows.length + ' asset rows (API)');
  return { wrRows, assetRows };
}

// ── Pipeline: build a work-order dataset joined to asset master data ─────────
// Confirmed field names (from live response shapes 2026-10-16):
//   WORK ORDER (serviceAggregates[]):
//     id / workRequestId, aaid, assetDisplayName (=unit#), assetType,
//     assetProgram, assetDomicileSite, assetRentalStatus, vendor, suppliers,
//     status{description,type}, subStatus, isUrgent, lifecycleState,
//     lifecycleStateReason, delayReasonCodes[], damageDescription,
//     scheduledDateTime, expectedStartDateTime, actualStartDateTime,
//     expectedCompletedDateTime, completedDateTime, modifiedTimestamp,
//     suggestedItems[], escalations, totalEstimatePendingApprovalCost,
//     providers, alternateUniqueId
//   ASSET (assets[]): asset{aaid,assetType,displayName,fleetId,lifecycleState,
//     lifecycleStateReason}, fleetName, displayName, yard{...}, latestLocation{
//     odometerInKm, engineHours, geoFences, ...}
function _epochToIso(ms) {
  const n = Number(ms);
  if (!n || Number.isNaN(n)) return '';
  try { return new Date(n).toISOString(); } catch (_) { return ''; }
}
// Location fix time -> ISO: a number (or numeric string) < 1e12 is epoch seconds, else epoch ms;
// any other string must Date.parse. Missing / unparseable -> '' (the fix then counts as stale).
function _locIso(v) {
  if (v == null || v === '') return '';
  const num = typeof v === 'number' ? v : (/^\d+(\.\d+)?$/.test(String(v).trim()) ? Number(v) : NaN);
  const ms = Number.isFinite(num) ? (num < 1e12 ? num * 1000 : num) : Date.parse(String(v));
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try { return new Date(ms).toISOString(); } catch (_) { return ''; }
}
function _daysDownFrom(ms) {
  const n = Number(ms);
  if (!n || Number.isNaN(n)) return '';
  const d = Math.floor((Date.now() - n) / 86400000);
  return d >= 0 ? String(d) : '';
}

// Build an aaid -> asset-record map from the asset search (all pages).
async function _assetIndex(opts = {}) {
  const idx = new Map();
  const maxPages = opts.maxPages || 60;
  for (let page = 0; page < maxPages; page++) {
    const res = await searchAssets({ from: page * 150 });
    const list = (res && res.assets) || [];
    if (!list.length) break;
    for (const a of list) {
      const aaid = a && a.asset && a.asset.aaid;
      if (aaid && !idx.has(aaid)) idx.set(aaid, a);
    }
    if (list.length < 150) break;
  }
  return idx;
}

// Map one work-order aggregate (+ its matched asset) to a flat tracker row
// keyed by the AFP/Long-Dwell column names.
function _mapRow(wo, asset) {
  const a = (asset && asset.asset) || {};
  const loc = (wo && wo.latestLocation) || (asset && asset.latestLocation) || {};
  // suggestedItems[] fields (confirmed): level1/level2/level3 (+ vmrsL*Code,
  // reasonForRepair). Collect distinct non-empty L1/L2 + reasons.
  const l1 = []; const l2 = []; const l3 = []; const reasons = [];
  for (const si of (wo.suggestedItems || [])) {
    if (!si) continue;
    if (si.level1 && !l1.includes(si.level1)) l1.push(si.level1);
    if (si.level2 && !l2.includes(si.level2)) l2.push(si.level2);
    if (si.level3 && !l3.includes(si.level3)) l3.push(si.level3);
    if (si.reasonForRepair && !reasons.includes(si.reasonForRepair)) reasons.push(si.reasonForRepair);
  }
  // latestLocation carries odometerInMiles directly; fall back to km → miles.
  const odoMiles = loc.odometerInMiles != null ? Math.round(Number(loc.odometerInMiles))
    : (loc.odometerInKm != null ? Math.round(Number(loc.odometerInKm) * 0.621371) : null);
  return {
    serviceId:       wo.id || wo.workRequestId || '',
    aaid:            wo.aaid || a.aaid || '',
    assetId:         wo.assetDisplayName || a.displayName || '',       // unit number
    assetType:       wo.assetType || a.assetType || '',
    site:            wo.assetDomicileSite || '',
    fleetName:       wo.fleetName || (asset && asset.fleetName) || '',
    assetProgram:    wo.assetProgram || '',
    rentalStatus:    wo.assetRentalStatus || '',
    vendor:          wo.vendor || '',
    suppliers:       wo.suppliers || wo.providers || '',
    status:          _woStatusStr(wo),
    subStatus:       wo.subStatus || '',
    isUrgent:        wo.isUrgent === true || wo.isUrgent === 'true',
    lifecycleState:  wo.lifecycleState || a.lifecycleState || '',
    lifecycleReason: wo.lifecycleStateReason || a.lifecycleStateReason || '',
    delayReasons:    Array.isArray(wo.delayReasonCodes) ? wo.delayReasonCodes.join('; ') : '',
    damageDescription: wo.damageDescription || '',
    l1:              l1.join('; '),
    l2:              l2.join('; '),
    l3:              l3.join('; '),
    reasonForRepair: reasons.join('; '),
    scheduledDateTime:     _epochToIso(wo.scheduledDateTime),
    expectedStartDateTime: _epochToIso(wo.expectedStartDateTime),
    actualStartDateTime:   _epochToIso(wo.actualStartDateTime),
    expectedCompletedDateTime: _epochToIso(wo.expectedCompletedDateTime),
    completedDateTime:     _epochToIso(wo.completedDateTime),
    daysDown:        _daysDownFrom(wo.actualStartDateTime || wo.expectedStartDateTime || wo.scheduledDateTime),
    estimatePendingCost: wo.totalEstimatePendingApprovalCost != null ? wo.totalEstimatePendingApprovalCost : '',
    escalations:     wo.escalations ? (Array.isArray(wo.escalations) ? wo.escalations.join('; ') : String(wo.escalations)) : '',
    vendorWorkOrderIds: Array.isArray(wo.vendorWorkOrderIds) ? wo.vendorWorkOrderIds.join('; ') : '',
    odometerMiles:   odoMiles != null ? odoMiles : '',
    engineHours:     loc.engineHours != null ? loc.engineHours : '',
    vin:             a.vin || '',
    alternateUniqueId: wo.alternateUniqueId || '',
  };
}

// Pull a VIN (and a few other master-data fields) out of a full single-asset
// response. Confirmed shape: everything lives under asset.attributes{Text,
// Integer,Double,Boolean,Date}. VIN = asset.attributesText.vin.
function _assetDetailFields(full) {
  const a  = (full && full.asset) || {};
  const at = a.attributesText || {};
  const ai = a.attributesInteger || {};
  const ad = a.attributesDouble || {};
  return {
    vin:          at.vin || '',
    model:        at.model || at.modelName || '',
    manufacturer: at.manufacturer || at.make || '',
    modelYear:    ai.modelYear || at.modelYear || '',
    engineManufacturer: at.engineManufacturer || '',
    licensePlate: at.licensePlateId || at.licensePlate || '',
    odometerMiles: (full && full.latestLocation && full.latestLocation.odometerInMiles != null)
      ? Math.round(Number(full.latestLocation.odometerInMiles)) : '',
    engineHours:  (full && full.latestLocation && full.latestLocation.engineHours != null)
      ? full.latestLocation.engineHours : '',
  };
}

// Full pipeline: fetch all open work orders, index all assets, join by aaid,
// map, and (optionally) enrich each row with VIN/model via the full single-asset
// GET. Enrichment is one GET per unit — bounded to the WO set (typically the
// long-dwell list, not the whole fleet), and skippable via opts.enrich=false.
async function buildTrackerRows(opts = {}) {
  const [woList, assetIdx] = await Promise.all([
    searchAllPages(opts.searchRequest || {}, { maxPages: opts.maxPages || 50 }),
    _assetIndex(opts),
  ]);
  const rows = woList.map((wo) => _mapRow(wo, assetIdx.get(wo.aaid)));

  // Enrich with VIN/model from the full single-asset endpoint. Default on, but
  // BOUNDED: deduped by aaid, each GET has its own timeout, and the whole
  // enrichment phase is capped so it can never hang the pipeline. Skip entirely
  // with { enrich: false } for a fast list.
  if (opts.enrich !== false) {
    const uniqueAaids = [...new Set(rows.map((r) => r.aaid).filter(Boolean))];
    const perCallMs = opts.enrichPerCallMs || 8000;
    const maxEnrich = opts.enrichMax || uniqueAaids.length; // cap how many we enrich
    const seen = new Map();
    const withTimeout = (p, ms) => Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error('enrich-timeout')), ms)),
    ]);
    let done = 0;
    for (const aaid of uniqueAaids) {
      if (done >= maxEnrich) break;
      done++;
      try {
        const full = await withTimeout(getAsset(aaid), perCallMs);
        seen.set(aaid, _assetDetailFields(full));
      } catch (_) { seen.set(aaid, null); }
    }
    for (const r of rows) {
      const d = r.aaid && seen.get(r.aaid);
      if (d) {
        r.vin = d.vin || r.vin;
        r.model = d.model;
        r.manufacturer = d.manufacturer;
        r.modelYear = d.modelYear;
        if (d.odometerMiles !== '') r.odometerMiles = d.odometerMiles;
        if (d.engineHours !== '') r.engineHours = d.engineHours;
      }
    }
    logger.info('buildTrackerRows: enriched ' + done + '/' + uniqueAaids.length + ' unique assets');
  }

  logger.info('buildTrackerRows: ' + rows.length + ' work orders, ' + assetIdx.size + ' assets indexed'
    + (opts.enrich === false ? ' (no VIN enrichment)' : ' (VIN-enriched)'));
  return rows;
}

// ── Build the full fleet dataset in the app's fleet-row shape ────────────────
// Additive / opt-in: produces rows mapped to the SAME field names the renderer
// + merges expect (see aap_api_mapper.toFleetRow), so this can feed the live
// pipeline or be previewed side-by-side with the scrape before any switch.
//
// opts:
//   domiciles   : array of site codes to filter (defaults to settings.domiciles)
//   withComments: fetch per-WO service detail for the comment thread (default true)
//   withVin     : fetch per-asset detail for VIN/model (default true)
//   maxPages    : WO search page cap
//   detailCap   : max per-unit detail GETs (bounds the comment/VIN enrichment)
// VERIFIED MODEL (2026-10-16): the app's fleet set = ASSETS whose domicileSite
// OR operator is in the configured filter list (settings.domiciles, which mixes
// site codes AND operator/SCAC codes — exactly replicating the scrape's loose
// `search=` behavior). The asset lifecycleState is the source of truth for
// availability (matches the app's unavailable count). Work orders are attached
// as enrichment (vendor, status, L1/L2, comment thread). A unit that is
// UNAVAILABLE in asset lifecycle but has no open WO still appears — just as the
// app shows it.
//
// opts:
//   domiciles    : filter list (defaults to settings.domiciles)
//   unavailableOnly : only return UNAVAILABLE units (default false → full fleet)
//   withComments : fetch per-WO service detail for the comment thread (default true)
//   withVin      : fetch per-asset detail for VIN/model (default true)
//   detailCap    : cap per-unit detail GETs (bounds enrichment)
//   secondaryDetailCap : cap secondary-WO detail GETs (default = detailCap)
// The domicile/operator filter list the fleet build scopes to: opts.domiciles,
// else settings.domiciles, else DEFAULT_DOMICILES; trimmed + uppercased.
// Also used by the FAS escalation detector so both read the same units.
function resolveDomicileFilter(opts = {}) {
  let filters = opts && opts.domiciles;
  if (!filters) {
    try {
      const store = require('../store');
      const s = store.load('settings', {});
      filters = (s.domiciles && s.domiciles.length) ? s.domiciles
        : require('../config/defaults').DEFAULT_DOMICILES;
    } catch (_) { filters = []; }
  }
  return (filters || []).map((d) => String(d).trim().toUpperCase());
}

async function buildFleetDataset(opts = {}) {
  const mapper = require('./aap_api_mapper');

  // Resolve the filter list from settings unless explicitly provided.
  const filterVals = resolveDomicileFilter(opts);

  // Asset-search fleet ids: opts.assetFleetIds, else settings.assetFleetIds,
  // else DEFAULT_ASSET_FLEET_IDS. AAP requires a non-empty list (HTTP 400
  // "at least one fleet id is required"), so every id is validated and an
  // unknown one is dropped instead of failing the whole search.
  let fleetIdsWanted = opts.assetFleetIds;
  if (!Array.isArray(fleetIdsWanted) || !fleetIdsWanted.length) {
    fleetIdsWanted = null;
    try {
      const s = require('../store').load('settings', {});
      if (Array.isArray(s.assetFleetIds) && s.assetFleetIds.length) fleetIdsWanted = s.assetFleetIds;
    } catch (_) { /* use the default */ }
  }
  fleetIdsWanted = [...new Set((fleetIdsWanted || DEFAULT_ASSET_FLEET_IDS)
    .map((id) => String(id || '').trim()).filter(Boolean))];
  const { used: assetFleetIds, dropped: droppedFleetIds } = await _validateAssetFleetIds(fleetIdsWanted);
  logger.info('buildFleetDataset: asset fleet ids used [' + assetFleetIds.join(',') + ']'
    + ', dropped [' + droppedFleetIds.join(',') + ']');

  // 1) ASSET SET — union of domicileSite-matched and operator-matched assets.
  //    This is the app's fleet scope. Keyed by aaid. We request the master-data
  //    fields IN BULK via fieldsToReturn (confirmed the search honors it), so
  //    operator / owner / domicileSite / bodyType / VIN / make come back for
  //    EVERY unit in the search result — no per-unit getAsset loop needed.
  // NOTE: maintenanceScheduleStatuses is NOT requestable here — the v2 asset
  // search rejects it (HTTP 400). PM due dates come from per-unit getAsset()
  // (hydration for down units + lazy refreshUnit on panel open) instead.
  const BULK_FIELDS = ['displayName', 'operator', 'owner', 'domicileSite', 'bodyType',
    'assetType', 'vin', 'manufacturerName', 'engineManufacturerName', 'program',
    'lifecycleState', 'lifecycleStateReason',
    // NOTE: the asset search does NOT carry open-WR counts (confirmed: only
    // displayName/yard/latestLocation come back). The U/P column is populated
    // from per-category open-WO tallies instead (see openUnplannedByAaid /
    // openPlannedByAaid below).
    // Location fields so EVERY unit shows a "Last Geofence" (geoFences are
    // confirmed valid search fields — DEFAULT_ASSET_SEARCH_REQUEST requests them).
    'geoFences', 'yardBuildingID', 'latestLocationTimestamp', 'geoPoint'];
  // FLEET SCOPE: the domicileSite/operator fieldFilters define the fleet, inside
  // the validated assetFleetIds. ONE asset-search attempt, with that list. A
  // request without fleet ids is not tried: AAP always answers it with HTTP 400
  // "at least one fleet id is required" (live, 2026-11-18).
  // boundingBox: null — the default box (DEFAULT_ASSET_SEARCH_REQUEST) drops
  // assets with no GPS position, e.g. not-yet-delivered ORDERED tractors
  // (AMZ503669: live search returned it only with boundingBox null). The
  // domicile/operator filters + fleet ids + lifecycle states already scope the
  // result, so removing the geographic box does not widen it past the fleet.
  // Any error (4xx/5xx, auth, AAP_API_TIMEOUT) THROWS, and 0 assets for a
  // non-empty domicile list throws AAP_ASSET_SEARCH_EMPTY, so callers keep the
  // last-good fleet.
  const assetPass = async (fleetIds, st) => {
    const byAaid = new Map();    // aaid -> asset summary record
    for (const key of ['domicileSite', 'operator']) {
      for (let page = 0; page < (opts.maxPages || 60); page++) {
        const res = await searchAssets({
          from: page * 150,
          fieldFilters: filterVals.length ? [{ key, values: filterVals }] : [],
          fieldsToReturn: BULK_FIELDS,
          // DEFAULT_ASSET_SEARCH_REQUEST only asks for ACTIVE + UNAVAILABLE, so
          // units in the ORDERED lifecycle (on-order / not yet in service) were
          // never returned. Request all three — the same set the original
          // scrape path (aap.js) and aap_lifecycle_api ALLOWED_STATES use.
          lifecycleStates: [
            { state: 'ACTIVE', reasons: [] },
            { state: 'UNAVAILABLE', reasons: [] },
            { state: 'ORDERED', reasons: [] },
          ],
          fleetIds,
          boundingBox: null,
        });
        st.calls++;
        const list = (res && res.assets) || [];
        if (!list.length) break;
        for (const a of list) {
          const aaid = a && a.asset && a.asset.aaid;
          if (aaid && !byAaid.has(aaid)) byAaid.set(aaid, a);
        }
        if (list.length < 150) break;
        if (!filterVals.length) break; // unfiltered: don't page the whole fleet
      }
    }
    return byAaid;
  };
  const assetByAaid = await assetPass(assetFleetIds, { calls: 0 });
  if (!assetByAaid.size && filterVals.length) {
    throw Object.assign(new Error('AAP asset search returned 0 units for the Managed Domiciles — keeping the last good fleet'),
      { code: 'AAP_ASSET_SEARCH_EMPTY' });
  }
  logger.info('buildFleetDataset: asset search returned ' + assetByAaid.size + ' assets (' + assetFleetIds.length + ' fleet ids)');

  // 2) WORK ORDERS — fetch WOs for the same filter, index by aaid, choosing the
  //    CURRENT OPEN WO per unit. A unit accumulates many historical WOs; picking
  //    "most recently modified" can land on a CLOSED one (and its serviceId gives
  //    a Split-View URL to a closed WR). So prefer an OPEN-status WO, then break
  //    ties by recency. (Bug fix: 321187/321186/321946 were getting the wrong /
  //    no serviceUrl because a non-open WO won the most-recent tiebreak.)
  const OPEN_STATUSES = new Set(['CREATED', 'PENDING', 'PENDING_REVIEW', 'SCHEDULED',
    'WORK_IN_PROGRESS', 'WORK_ORDER_ASSIGNED', 'ESTIMATE_APPROVED',
    'ESTIMATE_PENDING_APPROVAL', 'ESTIMATE_REJECTED']);
  const woByAaid = new Map();
  const woTs = (w) => Number(w.modifiedTimestamp || w.actualStartDateTime || w.scheduledDateTime || 0);
  const woIsOpen = (w) => {
    const s = _woStatusStr(w);
    const completed = w && (w.completedDateTime || w.completedDate);
    return OPEN_STATUSES.has(String(s).toUpperCase()) || (!completed && !/complet|closed|cancel/i.test(String(s)));
  };
  // Autopilot defects item 6.1 (approved): between two open WOs the repair WO beats the tow WO, so a
  // comment on the tow WR can no longer flip the primary (repair WR primary, tow WR secondary).
  const WK = require('../autopilot/wr-kind');
  const woIsTow = (w) => WK.kindOf(WK.wrKindInputOfWo(w)) === 'tow';
  const woBetter = (cand, prev) => {
    if (!prev) return true;
    const co = woIsOpen(cand), po = woIsOpen(prev);
    if (co !== po) return co;            // an open WO always beats a non-open one
    if (co) {
      const ct = woIsTow(cand), pt = woIsTow(prev);
      if (ct !== pt) return !ct;         // open repair WO beats open tow WO
    }
    return woTs(cand) > woTs(prev);      // otherwise newest wins
  };
  const woReq = Object.assign({}, opts.searchRequest || {});
  if (filterVals.length) woReq.assetDomicileSites = filterVals; // WO search accepts site+operator tokens here
  const woList = await searchAllPages(woReq, { maxPages: opts.maxPages || 50 });
  for (const w of woList) {
    if (!w.aaid) continue;
    if (woBetter(w, woByAaid.get(w.aaid))) woByAaid.set(w.aaid, w);
  }

  // FLEET DISCOVERY — additive. An in-scope WO whose asset did not come back
  // from the asset search belongs to a fleet the list doesn't know (AMZ503669
  // case). Learn that fleet: getAsset -> fleetId, getFleet validation, ONE more
  // asset pass with the union, merge new assets, persist the new ids.
  await _discoverAssetFleets({ woByAaid, assetByAaid, assetFleetIds, assetPass, cap: opts.fleetDiscoveryCap });

  // Optionally narrow to UNAVAILABLE assets only.
  const assetEntries = [...assetByAaid.values()].filter((a) => {
    if (opts.unavailableOnly) return String(a.asset && a.asset.lifecycleState).toUpperCase() === 'UNAVAILABLE';
    return true;
  });

  // U/P COLUMN — open WORK-REQUEST counts per asset, by category. The asset
  // record carries NO open-WR count fields (confirmed via getAsset + asset
  // search: only displayName/yard/latestLocation come back). The ONLY reliable
  // source is the WO search itself, counting OPEN WOs per aaid for each
  // category. `category` is NON-nullable on the search body, so we run one pass
  // per value. The UNPLANNED open set is already `woList` above (the default
  // searchRequest is UNPLANNED + the open-status list); we add a PLANNED pass.
  // Counts are indexed by aaid and attached to each row below.
  // The open WO objects are kept per aaid too (same lists as the counts), so
  // the row can attach every OTHER open WO as a secondary card below.
  const openUnplannedByAaid = new Map();
  const openPlannedByAaid = new Map();
  const openUnplannedWosByAaid = new Map();
  const openPlannedWosByAaid = new Map();
  const _pushTo = (m, k, w) => { const l = m.get(k); if (l) l.push(w); else m.set(k, [w]); };
  for (const w of woList) {
    if (w && w.aaid && woIsOpen(w)) {
      openUnplannedByAaid.set(w.aaid, (openUnplannedByAaid.get(w.aaid) || 0) + 1);
      _pushTo(openUnplannedWosByAaid, w.aaid, w);
    }
  }
  // Returned on the dataset: when false, openPlanned / planned secondaries are
  // missing because the pass failed, not because no planned WO is open.
  let plannedPassOk = true;
  try {
    const plannedReq = Object.assign({}, woReq, { category: 'PLANNED' });
    const plannedList = await searchAllPages(plannedReq, { maxPages: opts.maxPages || 50 });
    for (const w of plannedList) {
      if (w && w.aaid && woIsOpen(w)) {
        openPlannedByAaid.set(w.aaid, (openPlannedByAaid.get(w.aaid) || 0) + 1);
        _pushTo(openPlannedWosByAaid, w.aaid, w);
      }
    }
  } catch (e) {
    plannedPassOk = false;
    try { logger.warn('buildFleetDataset: PLANNED WO count pass failed: ' + e.message); } catch (_) { /* noop */ }
  }

  // 3) Build one fleet row per ASSET (the app's set). Attach the current WO if
  //    the unit has one; units with no open WO still appear (lifecycle-driven).
  const detailCap = opts.detailCap != null ? opts.detailCap : assetEntries.length;
  // Secondary WO detail GETs have their own budget (default = detailCap), so
  // a unit early in the loop with several secondaries can't use up the
  // budget that later units' primaries need.
  const secondaryDetailCap = opts.secondaryDetailCap != null ? opts.secondaryDetailCap : detailCap;
  const perCallMs = opts.detailPerCallMs || 8000;
  const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('detail-timeout')), ms))]);

  const rows = [];
  const _xf = _extractFlags();
  let detailDone = 0;
  let secondaryDetailDone = 0;
  let woFallbacks = 0;
  for (const assetSummary of assetEntries) {
    const aaid = assetSummary.asset && assetSummary.asset.aaid;
    let wo = (aaid && woByAaid.get(aaid)) || null;

    // FALLBACK: the bulk site-filtered WO search can miss a unit's open WO
    // (paged out, or the WO's domicile token didn't match the asset's). Without
    // the WO we have no serviceUrl → Split View can't open the Relay pane. So
    // for any in-scope unit that ended up with no WO, query its open WO directly
    // by equipmentId (bounded). Confirmed fix for 321187/321186/321946.
    const unitNum = assetSummary.asset && assetSummary.asset.displayName;
    if (!wo && unitNum && opts.woFallback !== false && woFallbacks < (opts.woFallbackCap || assetEntries.length)) {
      try {
        const found = await withTimeout(findOpenWO(unitNum), perCallMs);
        if (found) { wo = found; woFallbacks++; }
      } catch (_) { /* no WO available */ }
    }

    // Enrich with the comment thread from the full service detail (bounded).
    let serviceDetail = null;
    if (wo && opts.withComments !== false && detailDone < detailCap && (wo.id || wo.workRequestId)) {
      try { serviceDetail = await withTimeout(getService(wo.id || wo.workRequestId), perCallMs); detailDone++; }
      catch (_) { /* leave comments empty */ }
    }

    // Map to the app's fleet-row shape. When there's no WO, synthesize a minimal
    // WO-like object from the asset so lifecycle/site/unit still populate.
    const woOrAsset = wo || {
      assetDisplayName: assetSummary.asset && assetSummary.asset.displayName,
      aaid,
      assetType: assetSummary.asset && assetSummary.asset.assetType,
      lifecycleState: assetSummary.asset && assetSummary.asset.lifecycleState,
      lifecycleStateReason: assetSummary.asset && assetSummary.asset.lifecycleStateReason,
    };
    const row = mapper.toFleetRow(woOrAsset, assetSummary, serviceDetail);
    // U/P column: open unplanned / planned WR counts for THIS asset, from the
    // per-category open-WO tallies built above (the asset record itself has no
    // such field). Keyed by aaid.
    row.openUnplanned = (aaid && openUnplannedByAaid.get(aaid)) || 0;
    row.openPlanned = (aaid && openPlannedByAaid.get(aaid)) || 0;
    // Asset lifecycle is the SOURCE OF TRUTH for availability. A WO's own
    // lifecycleState/Reason can lag badly (a zombie "open" WO from years ago),
    // so always override from the asset.
    const _assetState = assetSummary.asset && assetSummary.asset.lifecycleState;
    const _assetReason = assetSummary.asset && assetSummary.asset.lifecycleStateReason;
    row.lifecycleState = mapper.mapLifecycleState(_assetState) || row.lifecycleState;
    const _assetUnavailable = /unavail/i.test(String(_assetState || ''));
    // ORDERED (new-delivery) unit with an OPEN, non-cancelled WO: that WO is
    // current work (e.g. AMZ503669's "New Delivery Tractor Inspection"), not a
    // zombie, so its WR fields stay. Cancelled WOs never count.
    const _orderedOpenWo = /^ordered$/i.test(String(_assetState || '')) && !!wo && woIsOpen(wo) && !_woIsCancelled(wo);
    if (_assetUnavailable) {
      // Unavailable: use the asset's reason (truth); only keep the WO-derived
      // reason if the asset doesn't carry one.
      row.lifecycleReason = mapper.mapLifecycleReason(_assetReason) || row.lifecycleReason;
    } else if (_orderedOpenWo) {
      // Ordered: no unavailable reason; the open WO's fields stay on the row.
      row.lifecycleReason = '';
    } else {
      // AVAILABLE / Active: the unit is in service — it has NO unavailable
      // reason, and any WO the bulk search attached is HISTORICAL (a zombie
      // "open" WO that was never closed). Clear the WO framing so the row shows
      // as a clean in-service unit instead of "Active / Offsite Shop Repair"
      // with a 2-year-old work order (124124). Asset master data stays.
      row.lifecycleReason = '';
      row.vendor = '';
      row.serviceState = '';
      row.subState = '';
      row.serviceCategory = '';
      row.issueDetails = '';
      row.issueSummary = '';
      row.workRequestId = '';
      row.serviceUrl = '';
      row._serviceId = '';
      row.created = '';
      row.completed = '';
      row.repairTimeline = '';
      row.fullConversation = '';
      row.level1 = '';
      row.level2 = '';
      row.relaySynced = false;
      wo = null; // ensure no secondary/detail logic treats it as having a WO
    }

    // SECONDARY WOs — every OTHER open WO for this asset (unplanned first, then
    // planned, newest first), from the same lists the U/P counts come from, so
    // openPlanned=1 means the planned WO is attached. Detail (comments) only
    // when withComments is on, inside the same per-call timeout + detail budget.
    const secondary = [];
    if (wo && aaid) {
      const primaryId = wo.workRequestId || wo.id;
      const byNewest = (l) => (l || []).slice().sort((a, b) => woTs(b) - woTs(a));
      const seen = new Set([primaryId]);
      const cands = [];
      for (const [list, wrType] of [[openUnplannedWosByAaid.get(aaid), 'unplanned'], [openPlannedWosByAaid.get(aaid), 'planned']]) {
        for (const w of byNewest(list)) {
          const id = w.workRequestId || w.id;
          if (!id || seen.has(id)) continue;
          seen.add(id);
          cands.push({ w, wrType });
        }
      }
      for (const { w, wrType } of cands.slice(0, 6)) {
        let sd = null;
        if (opts.withComments !== false && secondaryDetailDone < secondaryDetailCap) {
          try { sd = await withTimeout(getService(w.workRequestId || w.id), perCallMs); secondaryDetailDone++; }
          catch (_) { /* leave the secondary's comments empty */ }
        }
        const entry = mapper.toSecondaryWR(w, sd, { wrType });
        if (entry) secondary.push(entry);
      }
    }
    row._secondaryWRs = secondary;
    row._plannedWRData = secondary.find((s) => s._wrType === 'planned') || null;

    // ASSET MASTER DATA — read straight from the BULK search result's
    // attributesText (operator, owner, domicileSite, bodyType, make, VIN). This
    // populates every unit instantly with no per-unit getAsset call, and fixes
    // the blank operator (incl. AKJJI), site, and box-truck body type.
    const at = (assetSummary.asset && assetSummary.asset.attributesText) || {};
    if (at.operator)     row.operator = at.operator;
    if (at.owner)        row.owner = at.owner;
    if (at.domicileSite) row.domicileSite = at.domicileSite;
    if (at.bodyType)     row.bodyType = mapper.mapBodyType(at.bodyType, assetSummary.asset && assetSummary.asset.assetType);
    if (at.vin)          row.vin = at.vin;
    if (at.manufacturerName) row.manufacturer = at.manufacturerName;
    if (at.engineManufacturerName) row.engineManufacturer = at.engineManufacturerName;
    // FUEL (Contact Book dealer pick): live AAP value when the search carries it, else the
    // fuel cache (AAP/VIN decode), else a model-text CNG hint. No extra call, never throws.
    try { require('../dealers/vin-fuel').getVinFuel().applyToRow(row, { aaid, raw: at.fuelType }); } catch (_) { /* fuel is best effort */ }

    // PM due dates — from the asset's maintenanceScheduleStatuses[] if the bulk
    // search returned it (requested via BULK_FIELDS). Sets raw pm*Due fields +
    // the short pills, same formatter as the scrape path.
    try {
      const mss = (assetSummary.asset && assetSummary.asset.maintenanceScheduleStatuses);
      if (Array.isArray(mss) && mss.length) {
        const pmRaw = mapper.pmDueFields({ maintenanceScheduleStatuses: mss }, _xf.enabled ? { all: true, now: Date.now() } : undefined);
        Object.assign(row, pmRaw);
        const { parsePMDates } = require('./relay');
        if (parsePMDates) {
          const pm = parsePMDates(pmRaw);
          row.pmB = pm.pmB; row.pmX = pm.pmX; row.dot = pm.dot; row.quarterlyLift = pm.quarterlyLift;
        }
      }
    } catch (_) { /* PM best-effort */ }

    // LOCATION — the v2 asset search returns location fields (geoFences, etc.)
    // requested via BULK_FIELDS, but their nesting varies. Try the common spots
    // so every unit gets a "Last Geofence". Falls back to the domicile site.
    try {
      if (!row.geofence) {
        const asset = assetSummary.asset || {};
        const ll = assetSummary.latestLocation || asset.latestLocation || {};
        const gf = (g) => (Array.isArray(g) && g.length) ? (g[0] && (g[0].name || g[0].geofenceName || g[0])) : '';
        row.geofence = gf(ll.geoFences) || gf(asset.geoFences) || gf(assetSummary.geoFences)
          || ll.geofenceName || ll.yardBuildingID || asset.yardBuildingID
          || row.domicileSite || '';
      }
    } catch (_) { /* geofence best-effort */ }
    // Repair timeline location (design §16): the raw AAP fix, set on every row (no domicile
    // fallback), from fields the bulk search already returns. No extra call.
    try {
      const asset = assetSummary.asset || {};
      const ll = assetSummary.latestLocation || asset.latestLocation || {};
      const g0 = Array.isArray(ll.geoFences) && ll.geoFences.length ? ll.geoFences[0] : null;
      row.assetGeofence = String((g0 && (typeof g0 === 'string' ? g0 : (g0.name || g0.geofenceName))) || ll.yardBuildingID || '');
      row.assetGeofenceAt = _locIso(ll.latestLocationTimestamp ?? ll.timestamp ?? ll.locationTimestamp
        ?? asset.latestLocationTimestamp ?? assetSummary.latestLocationTimestamp);
      const gp = ll.geoPoint || null;
      const lat = gp ? Number(gp.latitude ?? gp.lat) : NaN;
      const lng = gp ? Number(gp.longitude ?? gp.lng) : NaN;
      row.assetLatLng = gp && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
    } catch (_) { /* location best-effort */ }

    rows.push(row);
  }

  const unavailableCount = rows.filter((r) => /unavailable/i.test(String(r.lifecycleState || ''))).length;
  if (woFallbacks) logger.info('buildFleetDataset: ' + woFallbacks + ' per-unit WO fallbacks (bulk search missed their open WO)');
  logger.info('buildFleetDataset: ' + rows.length + ' units ('
    + 'unavailable: ' + unavailableCount + ', filter: [' + filterVals.join(',') + '], '
    + 'comments: ' + (opts.withComments !== false) + ', vin: ' + (opts.withVin !== false) + ')');
  // Down units still without a fuel type: one vPIC VIN-decode batch (<= 50 VINs), fire and forget.
  // The answer lands in the vinFuelCache and reaches the rows on the next sync; never blocks this one.
  try { Promise.resolve(require('../dealers/vin-fuel').getVinFuel().afterSync(rows)).catch(() => {}); } catch (_) { /* fuel is best effort */ }
  return { rows, count: rows.length, unavailableCount, filter: filterVals, syncedAt: new Date().toISOString(), source: 'aap-api', plannedPassOk };
}

// Find a unit's CURRENT OPEN work order, unconstrained by the restrictive
// DEFAULT_SEARCH_REQUEST (fleetIds/assetPrograms/lifecycleStates/status set).
// CONFIRMED (2026-10-16): searching a unit with the default filter can return 0
// WOs even when it has open ones (its program/status isn't in the default set),
// which is why some units got no serviceUrl. Here we query by equipmentId with
// the status filter CLEARED (UNPLANNED, then PLANNED), see every WO, and pick
// the open one (newest tiebreak). Returns the WO object or null.
async function findOpenWO(unitNumber) {
  const u = String(unitNumber || '').trim().toUpperCase();
  if (!u) return null;

  const ts = (w) => Number(w.modifiedTimestamp || w.actualStartDateTime || w.scheduledDateTime || 0);
  const isOpen = (w) => {
    const s = _woStatusStr(w);
    const completed = w && (w.completedDateTime || w.completedDate);
    return (!completed && !/complet|closed|cancel/i.test(String(s)));
  };
  const pickOpen = (list) => {
    if (!list || !list.length) return null;
    list = list.slice().sort((a, b) => ((isOpen(b) ? 1 : 0) - (isOpen(a) ? 1 : 0)) || (ts(b) - ts(a)));
    return isOpen(list[0]) ? list[0] : null;
  };

  // ATTEMPT 1 — fast path: query by equipmentId, clear ONLY the status filter.
  // Works for the common case (unit's program/lifecycle/fleet match the default
  // body). `{ equipmentIds:[u], statuses:[] }` returned all WOs live.
  let res = await searchServices({ equipmentIds: [u], statuses: [], page: 1 });
  let hit = pickOpen((res && res.serviceAggregates) || []);
  if (hit) return hit;

  // ATTEMPT 2 — the PLANNED pass. Attempt 1 is pinned to the default category
  // ('UNPLANNED'), so a unit whose only OPEN WO is PLANNED (e.g. a DAMAGE work
  // request — 922483, B13014, 321186, B62020: Status=Scheduled, Sub=Created) is
  // dropped by attempt 1. `category` and `fleetIds` are NON-NULLABLE: AAP
  // answers HTTP 400 to category:null, fleetIds:null or a missing fleetIds
  // (livecheck v2 tiers 2-4), so we never send null. The fleet/program/
  // lifecycle defaults stay (the caller's keys merge over DEFAULT_SEARCH_REQUEST).
  res = await searchServices({ equipmentIds: [u], statuses: [], category: 'PLANNED', page: 1 });
  hit = pickOpen((res && res.serviceAggregates) || []);
  if (hit) {
    logger.info('findOpenWO: ' + u + ' resolved via PLANNED pass (outside the default UNPLANNED category)');
  }
  return hit;
}

// ── Per-unit refresh: fresh data for ONE unit via the API ────────────────────
// Replaces the (currently unused) per-unit relay scrape. Given a unit number,
// resolves its current open WO + asset, returns a mapped fleet row with the
// live comment thread. Used by the detail-panel refresh button.
async function refreshUnit(unitNumber) {
  const mapper = require('./aap_api_mapper');
  const u = String(unitNumber || '').trim().toUpperCase();
  if (!u) throw new Error('refreshUnit: no unit number');

  // Fetch ALL of the unit's work orders (planned + unplanned, open + closed),
  // unconstrained by the restrictive default filter. We show every WO as a card
  // in the detail pane — a closed WO is still a work order worth seeing.
  let allWOs = [];
  let unplannedWOs = [];
  const plannedIds = new Set();
  // false when this call could not see the unit's PLANNED WOs (the PLANNED
  // search failed / timed out, or the whole search threw). Hydration then
  // keeps the planned WO the bulk build attached instead of dropping it.
  let plannedPassOk = false;
  const _wid = (w) => (w && (w.workRequestId || w.id)) || '';
  try {
    const r1 = await searchServices({ equipmentIds: [u], statuses: [], page: 1 });
    unplannedWOs = (r1 && r1.serviceAggregates) || [];
    allWOs = unplannedWOs;
    // Attempt 1 is pinned to category UNPLANNED, so it never sees the unit's
    // PLANNED WOs (and a unit whose only open WO is PLANNED gets nothing). One
    // bounded PLANNED pass, always. `category`/`fleetIds` are non-nullable
    // (AAP 400s on null — livecheck v2), so the fleet/program/lifecycle
    // defaults stay. On failure the unit keeps the unplanned-only result.
    let plannedWOs = [];
    try {
      const rp = await _withTimeout(searchServices({
        equipmentIds: [u], statuses: [], category: 'PLANNED', page: 1,
      }), 8000);
      plannedWOs = (rp && rp.serviceAggregates) || [];
      plannedPassOk = true;
    } catch (_) { plannedWOs = []; }
    const seenIds = new Set(unplannedWOs.map(_wid).filter(Boolean));
    const extra = [];
    for (const w of plannedWOs) {
      const id = _wid(w);
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      plannedIds.add(id);
      extra.push(w);
    }
    allWOs = unplannedWOs.concat(extra);
  } catch (_) { allWOs = []; unplannedWOs = []; plannedPassOk = false; }

  // Classify WOs. The search with statuses:[] returns the unit's ENTIRE WO
  // history (every old completed/cancelled WO), so we must NOT show all of them
  // — only the CURRENTLY-RELEVANT ones.
  const _ts = (w) => Number(w.modifiedTimestamp || w.actualStartDateTime || w.scheduledDateTime || 0);
  const _statusOf = (w) => _woStatusStr(w);
  const _isCancelled = (w) => _woIsCancelled(w);
  const _isOpen = (w) => {
    const completed = w && (w.completedDateTime || w.completedDate);
    return (!completed && !/complet|closed|cancel/i.test(_statusOf(w)));
  };
  // Is the ASSET itself unavailable? The WO aggregate carries the asset's
  // lifecycleState; any WO row for this unit reflects it.
  const _unitUnavailable = allWOs.some((w) => /unavail/i.test(String(w && w.lifecycleState || '')));

  const openWOs = allWOs.filter(_isOpen).sort((a, b) => _ts(b) - _ts(a));

  // Primary WO selection:
  //  1) Newest OPEN work order (the normal case).
  //  2) No open WO → newest NON-cancelled WO (a just-completed WO still shows so
  //     the card/timeline render; its status pill reads its real state).
  //  3) Only cancelled WOs left → show the newest cancelled one ONLY when the
  //     unit is UNAVAILABLE and has no open WO (per rule: a cancelled WO is
  //     hidden unless it's the single thing explaining an unavailable unit).
  //     For an AVAILABLE unit, never surface a cancelled WO as the primary card.
  const byRecency = allWOs.slice().sort((a, b) => _ts(b) - _ts(a));
  // The PLANNED pass only adds secondaries: when attempt 1 has an open
  // (unplanned) WO it stays the primary, even if a planned WO is newer.
  const r1Open = unplannedWOs.filter(_isOpen).sort((a, b) => _ts(b) - _ts(a));
  let wo = r1Open[0] || openWOs[0] || null;
  if (!wo) {
    const newestNonCancelled = byRecency.find((w) => !_isCancelled(w)) || null;
    if (newestNonCancelled) {
      wo = newestNonCancelled;
    } else if (_unitUnavailable) {
      // Every WO is cancelled, but the unit is unavailable with no open WO —
      // surface the newest cancelled WO as the last-resort explanation.
      wo = byRecency[0] || null;
    } else {
      wo = null; // available unit, only cancelled history → show no WR card
    }
  }

  // Asset summary + full detail (VIN) via the aaid.
  let assetSummary = null, serviceDetail = null;
  const aaid = wo && wo.aaid;
  if (wo && (wo.id || wo.workRequestId)) {
    try { serviceDetail = await getService(wo.id || wo.workRequestId); } catch (_) {}
  }
  let full = null;
  if (aaid) { try { full = await getAsset(aaid); } catch (_) {} }

  // relay-extract §9.1/§11.3: Relay service history + fact extraction (flag on only).
  const _xf = _extractFlags();
  let _history = null;
  if (_xf.enabled && wo && (wo.id || wo.workRequestId)) {
    _history = await _cachedServiceHistory(wo.id || wo.workRequestId, wo.modifiedTimestamp || (serviceDetail && serviceDetail.modifiedDateTime));
  }
  const row = mapper.toFleetRow(wo || { assetDisplayName: u }, assetSummary, serviceDetail,
    _xf.enabled ? { extract: _xf, history: _history, now: Date.now() } : undefined);

  // Attach ONLY the OTHER CURRENTLY-OPEN work orders as secondary cards (a unit
  // with one open unplanned + one open planned WR shows both). We deliberately
  // DO NOT list the unit's old completed/closed/cancelled WOs here — those are
  // history, not current work, and listing them cluttered the pane with
  // irrelevant cards (e.g. 322377 has ONE active WO but the full-history query
  // returned many old closed ones). A just-closed WO only surfaces as the
  // PRIMARY card (the openWOs[0]||newest fallback above), never as a secondary.
  const primaryId = wo ? (wo.workRequestId || wo.id) : null;
  // Unplanned first, then planned (each newest first), same order as the bulk build.
  const others = openWOs.filter((w) => (w.workRequestId || w.id) !== primaryId)
    .sort((a, b) => (plannedIds.has(_wid(a)) ? 1 : 0) - (plannedIds.has(_wid(b)) ? 1 : 0));
  const secondary = [];
  const SECONDARY_CAP = 6;
  for (const w of others.slice(0, SECONDARY_CAP)) {
    let sd = null;
    const wid = w.workRequestId || w.id;
    // Bounded per call: up to 6 secondaries per unit inside the hydration loop.
    if (wid) { try { sd = await _withTimeout(getService(wid), 8000); } catch (_) {} }
    const entry = mapper.toSecondaryWR(w, sd, { wrType: plannedIds.has(wid) ? 'planned' : undefined });
    if (entry) secondary.push(entry);
  }
  row._secondaryWRs = secondary.length ? secondary : [];
  row._plannedWRData = secondary.find((s) => s._wrType === 'planned') || null;
  row._plannedPassOk = plannedPassOk;
  if (full) {
    const d = mapper.assetDetailFields(full);
    row.vin = d.vin || row.vin;
    row.manufacturer = d.manufacturer || row.manufacturer;
    row.engineManufacturer = d.engineManufacturer || row.engineManufacturer || '';
    row.modelYear = d.modelYear || row.modelYear || '';
    try { require('../dealers/vin-fuel').getVinFuel().applyToRow(row, { aaid, raw: d.fuelRaw }); } catch (_) { /* fuel is best effort */ }
    if (d.operator)     row.operator = d.operator;
    if (d.owner)        row.owner = d.owner;
    if (d.domicileSite) row.domicileSite = d.domicileSite;
    if (d.bodyType)     row.bodyType = d.bodyType;
    if (d.odometerMiles !== '') row.odometerMiles = d.odometerMiles;
    if (d.engineHours !== '') row.engineHours = d.engineHours;
    // Asset lifecycle = source of truth.
    const a = full.asset || {};
    row.lifecycleState = mapper.mapLifecycleState(a.lifecycleState) || row.lifecycleState;
    if (!wo) row.lifecycleReason = mapper.mapLifecycleReason(a.lifecycleStateReason) || row.lifecycleReason;

    // PM due dates — from the asset's maintenanceScheduleStatuses[] (getAsset).
    // Set the raw per-label fields (pmBDue/pmXDue/dotDue/quarterlyLiftDue) AND
    // the short display pills (pmB/pmX/dot/quarterlyLift) via relay's parser so
    // the detail panel + grid show them exactly like the scrape path did.
    try {
      const pmRaw = mapper.pmDueFields(full, _xf.enabled ? { all: true, now: Date.now() } : undefined);
      const _hasPm = pmRaw.pmBDue || pmRaw.pmXDue || pmRaw.dotDue || pmRaw.quarterlyLiftDue
        || pmRaw.pmADue || pmRaw.washDue || pmRaw.apuDue || pmRaw.svrDue || pmRaw.stateInspDue || pmRaw.r360Due
        || pmRaw.semiannualLiftDue || (Array.isArray(pmRaw.pmSchedule) && pmRaw.pmSchedule.length);
      if (_hasPm) {
        for (const k of Object.keys(pmRaw)) {
          if (Array.isArray(pmRaw[k]) && !pmRaw[k].length) continue;
          if (pmRaw[k]) row[k] = pmRaw[k];
        }
        const { parsePMDates } = require('./relay');
        if (parsePMDates) {
          const pm = parsePMDates(pmRaw);
          row.pmB = pm.pmB; row.pmX = pm.pmX; row.dot = pm.dot; row.quarterlyLift = pm.quarterlyLift;
        }
      }
    } catch (_) { /* PM parse best-effort */ }
  }

  // ASSET-IS-TRUTH guard: if the unit is AVAILABLE/Active (not unavailable), it
  // is in service — it has no current repair. A WO the history query attached
  // (even one with an "open" status) is a stale/zombie WO. Clear the WR framing
  // so an Active unit never shows "Active / Offsite Shop Repair" with an old
  // work order (124124). Decide from the authoritative asset lifecycle (full),
  // falling back to the WO aggregate's lifecycleState.
  const _finalState = String(row.lifecycleState || '');
  const _available = !/unavail/i.test(_finalState) && !!_finalState;
  // Same rule as buildFleetDataset: an ORDERED unit keeps its OPEN,
  // non-cancelled WO (a new-delivery inspection WR is current work).
  const _orderedOpenWo = /^ordered$/i.test(_finalState) && !!wo && _isOpen(wo) && !_isCancelled(wo);
  if (_orderedOpenWo) row.lifecycleReason = '';
  if (_available && !_orderedOpenWo) {
    row.lifecycleReason = '';
    row.vendor = '';
    row.serviceState = '';
    row.subState = '';
    row.serviceCategory = '';
    row.issueDetails = '';
    row.issueSummary = '';
    row.workRequestId = '';
    row.serviceUrl = '';
    row._serviceId = '';
    row.created = '';
    row.completed = '';
    row.repairTimeline = '';
    row.fullConversation = '';
    row.level1 = '';
    row.level2 = '';
    row.relaySynced = false;
    row._secondaryWRs = [];
    row._plannedWRData = null;
    row._plannedPassOk = true; // Active: no open WOs to keep
    if (_xf.enabled) {
      // The ten WR keys toFleetRow writes with extraction on (AC29).
      row.relayFacts = null;
      for (const k of ['relayFactsWr', 'createdBy', 'needBy', 'alternativeId', 'cause', 'correction', 'totalCost', 'salesforceCase', 'salesforceCaseUrl']) row[k] = '';
    }
  }
  return row;
}

// ── WORK-ORDER DETAIL (API-first) ────────────────────────────────────────────
// API replacement for aap_wo_scraper.scrapeWorkOrder(equipmentId). The scraper
// loaded /v2/service/<uuid> in a hidden BrowserWindow and did a 3-phase DOM
// scrape (WR label fields → Work Orders tab → Toggle Comments) that took
// seconds per unit and broke on any AAP UI change. But the serviceaggregate
// JSON (GET /api/v1/serviceaggregates/{id}) carries ALL of it as structured
// fields (confirmed live 2026-10-19): workRequest{ vendor, state/subState,
// isUrgent, damageDescription, title, alternateUniqueId, needByDateTime,
// createdBy, suggestedItem[L1/L2/L3], reportedLocation }, vendorWorkOrderIds[],
// and the full comment thread (workRequest.comments[] + workOrders[].comments[])
// from which the mapper already extracts fullConversation + the offsite URL.
//
// This returns the SAME object shape scrapeWorkOrder produced, so wo:scrape can
// prefer it with the DOM scraper as fallback. The only fields the API cannot
// provide are the vendor-PDF doc-scan cause/correction/cost for
// Kooner/Cummins/Cox (Phase-4 Documents tab) and the Salesforce deep link —
// those stay scraper-only edge cases; the API covers the core for every unit.
async function getWorkOrderDetailViaApi(equipmentId) {
  const mapper = require('./aap_api_mapper');
  const u = String(equipmentId || '').trim();
  if (!u) return { error: 'no equipmentId', equipmentId: '' };

  // Resolve the unit's current open WO (two-tier widen, same as findOpenWO).
  let wo = null;
  try {
    let r1 = await searchServices({ equipmentIds: [u.toUpperCase()], statuses: [], page: 1 });
    let list = (r1 && r1.serviceAggregates) || [];
    if (!list.length) {
      // PLANNED pass (category/fleetIds are non-nullable: AAP 400s on null).
      const r2 = await searchServices({ equipmentIds: [u.toUpperCase()], statuses: [], category: 'PLANNED', page: 1 });
      list = (r2 && r2.serviceAggregates) || [];
    }
    const ts = (w) => Number(w.modifiedTimestamp || w.actualStartDateTime || w.scheduledDateTime || 0);
    const isOpen = (w) => { const done = w && (w.completedDateTime || w.completedDate); return !done && !/complet|closed|cancel/i.test(_woStatusStr(w)); };
    const open = list.filter(isOpen).sort((a, b) => ts(b) - ts(a));
    wo = open[0] || list.slice().sort((a, b) => ts(b) - ts(a))[0] || null;
  } catch (e) {
    return { error: 'WO search failed: ' + e.message, equipmentId: u };
  }
  if (!wo) return { noWO: true, equipmentId: u, scrapedAt: new Date().toISOString() };

  const serviceId = wo.id || wo.workRequestId;

  // Full service detail (comments + estimates + nested workRequest).
  let detail = null;
  try { detail = await getService(serviceId); } catch (_) { /* best-effort */ }

  const wr = (detail && detail.workRequest) || {};
  const loc = wr.reportedLocation || {};
  const si = Array.isArray(wr.suggestedItem) && wr.suggestedItem[0] ? wr.suggestedItem[0] : {};
  const ms = (t) => (t ? new Date(Number(t)).toISOString() : '');

  // Full conversation + offsite URL via the proven mapper helpers.
  let fullConversation = '';
  let offsite = null;
  // relay-extract §9.1 (single-unit path): history + facts when extraction is on.
  const _xf = _extractFlags();
  let _extra;
  if (_xf.enabled) {
    const history = await _cachedServiceHistory(serviceId, wo.modifiedTimestamp || (detail && detail.modifiedDateTime));
    _extra = { extract: _xf, history, now: Date.now() };
  }
  let mapped = null;
  try {
    mapped = mapper.toFleetRow(wo, { asset: { displayName: u, aaid: wo.aaid } }, detail, _extra);
    fullConversation = mapped.fullConversation || '';
  } catch (_) { /* leave blank */ }
  try { offsite = mapper.extractOffsiteFromComments(detail); } catch (_) {}

  // Vendor WO + cost from the vendor work order(s) / line items when present.
  const woArr = (detail && detail.workOrders) || [];
  const firstWO = woArr[0] || {};
  const vendorWorkOrderId = (Array.isArray(detail && detail.vendorWorkOrderIds) && detail.vendorWorkOrderIds[0])
    || (Array.isArray(wo.vendorWorkOrderIds) && wo.vendorWorkOrderIds[0]) || firstWO.vendorWorkOrderId || '';
  const lineItems = (detail && detail.workOrderLineItems) || firstWO.lineItems || [];
  const totalCost = firstWO.totalCost || firstWO.cost ||
    (Array.isArray(lineItems) && lineItems.reduce((s, li) => s + (Number(li && (li.cost || li.amount)) || 0), 0)) || '';

  let offsiteUrl = offsite ? offsite.url : '';
  if (!offsiteUrl && wr.caseNumber) offsiteUrl = 'https://aap-na.corp.amazon.com/v2/offsite-events/' + String(wr.caseNumber).trim();

  // Extraction on: structured fills from the mapped row; totalCost is always a
  // '$1,234.56' string (or ''), never the raw reduce number (AC42).
  const _x = _xf.enabled ? {
    cause:             (mapped && mapped.cause) || firstWO.cause || '',
    correction:        (mapped && mapped.correction) || firstWO.correction || '',
    totalCost:         (mapped && mapped.totalCost) || (totalCost ? mapper._usd(Number(totalCost)) : ''),
    relayFacts:        (mapped && mapped.relayFacts) || null,
    relayFactsWr:      (mapped && mapped.relayFactsWr) || '',
    salesforceCase:    (mapped && mapped.salesforceCase) || '',
    salesforceCaseUrl: (mapped && mapped.salesforceCaseUrl) || '',
  } : null;

  const out = {
    // identity
    equipmentId:         wr.assetDisplayName || detail && detail.assetDisplayName || u,
    workRequestId:       wr.id || serviceId || '',
    serviceUrl:          'https://aap-na.corp.amazon.com/v2/service/' + serviceId,
    _serviceUUID:        serviceId,
    // WR fields
    vendor:              wr.vendor || wo.vendor || (detail && detail.vendor) || '',
    serviceState:        wr.state || (detail && detail.state) || '',
    subState:            wr.subState || (detail && detail.subState) || '',
    category:            (detail && detail.category) || si.level1 || '',
    urgent:              (wr.isUrgent != null ? wr.isUrgent : (detail && detail.isUrgent)) ? 'Urgent' : '',
    needBy:              ms(wr.needByDateTime),
    created:            ms(wr.createdDateTime),
    completed:           ms(wr.completedDateTime),
    createdBy:           wr.createdBy || '',
    lifecycleState:      (detail && detail.lifecycleState) || wo.lifecycleState || '',
    lifecycleReason:     (detail && detail.lifecycleStateReason) || wo.lifecycleStateReason || '',
    issueDetails:        wr.damageDescription || wr.title || '',
    // category tree (L1/L2/L3)
    level1:              si.level1 || '',
    level2:              si.level2 || '',
    level3:              si.level3 || '',
    // alt id
    altId:               wr.alternateUniqueId || '',
    alternativeId:       wr.alternateUniqueId || '',
    // vendor work order
    vendorWorkOrderId:   vendorWorkOrderId || '',
    cause:               firstWO.cause || '',
    correction:          firstWO.correction || '',
    totalCost:           totalCost || '',
    // offsite
    offsiteShopEvent:    (offsite && offsite.caseNumber) || wr.caseNumber || '',
    offsiteShopEventUrl: offsiteUrl || '',
    // full conversation
    fullConversation:    fullConversation,
    source:              'aap-api',
    scrapedAt:           new Date().toISOString(),
  };
  if (_x) Object.assign(out, _x);
  return out;
}

// ── Work-order creation (VRE recommendation API) ─────────────────────────────
// Creates an UNPLANNED / ACTIVE work order via the same endpoint the AAP web
// app uses when you build a WR by hand:
//
//   PUT /api/v1/vre/recommendation/UNPLANNED/ACTIVE
//
// Two-phase flow (mirrors the web app exactly):
//   Phase 1 — PUT the body with vendor:"UNASSIGNED". VRE returns a vendor
//             recommendation (recommendation.vendors[].vendor, ruleName,
//             autoAssignable). Nothing is committed yet.
//   Phase 2 — PUT the SAME body again with vendor set to the confirmed code
//             (the recommended one, or an operator override). This commits
//             the work order.
//
// The caller (WR wizard Submit) can stop after Phase 1 to let the operator
// confirm/override the vendor, then call again with confirmVendor set.

const CREATE_WO_PATH = '/api/v1/vre/recommendation/UNPLANNED/ACTIVE';
// REAL work-request creation endpoints (captured live 2026-10-19 from the AAP
// wizard's Create/Submit flow). The /vre/recommendation PUT above ONLY
// recommends; the WR is actually created by POST /createRepair (which returns
// the workRequestId), then the contact is attached via POST
// /createDriverConnection. This is the clean API path the wizard itself uses.
// AAP stores the driver phone as "<countryCode>-<number>" (what its own wizard
// sends after you pick "+1" and type the number) and splits on the FIRST dash
// when displaying. So "716-614-2167" showed as country 716 / number "614…"
// (partial) and a bare "7166142167" had no country code (blank). Normalize any
// typed format — "(716) 614-2167", "716.614.2167", "+1 716…", "1-716…" — to
// "1-7166142167". Non-US-length input falls back to digits only.
function toAapPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  if (d.length === 10) return '1-' + d;
  return d;
}

const CREATE_REPAIR_PATH = '/api/v1/createRepair';
const CREATE_DRIVER_CONNECTION_PATH = '/api/v1/createDriverConnection';

// Default urgency-reason mapping from the wizard's human label → API enum.
function _mapUrgencyReason(label) {
  const t = String(label || '').toLowerCase();
  if (/shortage|dea/.test(t))              return 'DEA_ASSET_SHORTAGE';
  if (/safety/.test(t))                    return 'SAFETY';
  if (/regulat|complian/.test(t))          return 'REGULATORY';
  return 'OTHER';
}

// Vendor display string → API vendor CODE (naive fallback). 'Volvo (ASIST)' →
// 'VOLVO'. Empty/falsy → 'UNASSIGNED' (Phase-1 sentinel). NOTE: uppercasing the
// display name is only a GUESS — AAP's VendorConfigDynamo id is NOT always the
// uppercased name (confirmed live 2026-10-19: "Amerit" → naive "AMERIT" → 400
// "Could not load VendorConfigDynamo with id AMERIT"). Prefer _resolveVendorCode
// which matches against the live vendor-config list; this stays as the fallback
// when the list is unavailable.
function _vendorCode(vendorName) {
  const raw = String(vendorName || '').trim();
  if (!raw) return 'UNASSIGNED';
  return raw.split(' (')[0].trim().toUpperCase();
}

// Resolve a vendor display string to the ACTUAL AAP vendorId using the live
// vendor-config list (getVendorConfigs). This is what prevents the
// "Could not load VendorConfigDynamo with id <X>" 400 — AAP only accepts a
// vendorId that exists in its config store, which is often NOT the uppercased
// display name. Matching is tolerant: exact vendorId, exact vendorName, then
// case-insensitive / stripped (" (ASIST)" suffix, non-alphanumerics) compares.
// Falls back to the naive _vendorCode(name) if nothing matches or the list
// can't be fetched, so behavior never regresses to worse than before.
function _normVendor(s) { return String(s || '').toLowerCase().replace(/\s*\(.*$/, '').replace(/[^a-z0-9]/g, '').trim(); }
// Test seam: tests inject a vendor-config list so _resolveVendorCode's matching
// can be verified without a live AAP call. null => use the live getVendorConfigs.
let _vendorListForTest = null;
function _setVendorListForTest(list) { _vendorListForTest = Array.isArray(list) ? list : null; }
async function _resolveVendorCode(vendorName) {
  const raw = String(vendorName || '').trim();
  if (!raw) return 'UNASSIGNED';
  if (raw.toUpperCase() === 'UNASSIGNED') return 'UNASSIGNED';
  let list = [];
  if (_vendorListForTest) { list = _vendorListForTest; }
  else { try { list = await getVendorConfigs(); } catch (_) { list = []; } }
  if (Array.isArray(list) && list.length) {
    const want = _normVendor(raw);
    // 1) exact vendorId (case-insensitive)
    let hit = list.find((v) => String(v.vendorId || '').toLowerCase() === raw.toLowerCase());
    // 2) exact vendorName (case-insensitive)
    if (!hit) hit = list.find((v) => String(v.vendorName || '').toLowerCase() === raw.toLowerCase());
    // 3) normalized vendorId / vendorName match (strips "(ASIST)", punctuation)
    if (!hit) hit = list.find((v) => _normVendor(v.vendorId) === want || _normVendor(v.vendorName) === want);
    // 4) normalized startsWith either way (e.g. "AMERITFLT" vs "AMERIT")
    if (!hit) hit = list.find((v) => { const id = _normVendor(v.vendorId), nm = _normVendor(v.vendorName); return id.startsWith(want) || want.startsWith(id) || nm.startsWith(want) || want.startsWith(nm); });
    if (hit && hit.vendorId) {
      logger.info('[vendor-resolve] "' + raw + '" -> vendorId "' + hit.vendorId + '" (via live vendor config)');
      return hit.vendorId;
    }
    logger.warn('[vendor-resolve] "' + raw + '" not found in ' + list.length + ' live vendor configs — using naive code "' + _vendorCode(raw) + '"');
  }
  return _vendorCode(raw);
}

// Pull the aaid out of a /v2/asset/<aaid> URL, or pass through a bare id.
function _aaidFromUrl(assetUrl) {
  const u = String(assetUrl || '');
  if (!u) return '';
  if (u.includes('/v2/asset/')) {
    return u.split('/v2/asset/')[1].split('?')[0].split('/')[0];
  }
  return u; // already a bare aaid
}

// Best-effort current location for the WO body. Prefers the asset's live GPS
// (latestLocation.geoPoint); falls back to a known domicile coordinate, then to
// a zeroed coordinate so the request still forms. Street/city are not available
// from the asset API — we leave them blank unless the caller supplies off-site
// address fields.
function _buildLocation(assetFull, opts) {
  const loc = {
    latitude: null, longitude: null,
    // Wizard sends full country name + a real IANA timeZone. Default to US East
    // (most of the fleet) when we can't reverse-geocode; VRE reads COUNTRY/STATE
    // rule attributes from these.
    street: '', city: '', subRegion: '', country: 'United States', postalCode: '',
    timeZone: 'America/New_York',
  };
  // Off-site address typed in the wizard wins (unit is away from its yard).
  if (opts && opts.offSite) {
    loc.street     = opts.locStreet || '';
    loc.city       = opts.locCity   || '';
    loc.subRegion  = opts.locState  || '';
    loc.postalCode = opts.locZip    || '';
    if (opts.locTimeZone) loc.timeZone = opts.locTimeZone;
  }
  // Prefer the live location-latest payload (same source the wizard uses). It
  // carries geoPoint + a reverse-geocoded address + timeZone.
  const llRaw = opts && opts.locationLatest;
  const ll = llRaw && (llRaw.location || llRaw.geoPoint || llRaw);
  if (ll) {
    const lat = ll.latitude != null ? ll.latitude : ll.lat;
    const lng = ll.longitude != null ? ll.longitude : (ll.lng != null ? ll.lng : ll.lon);
    if (lat != null) loc.latitude = lat;
    if (lng != null) loc.longitude = lng;
    if (!opts.offSite) {
      if (ll.street)     loc.street = ll.street;
      if (ll.city)       loc.city = ll.city;
      if (ll.subRegion || ll.state) loc.subRegion = ll.subRegion || ll.state;
      if (ll.postalCode || ll.zip)  loc.postalCode = ll.postalCode || ll.zip;
      if (ll.country)    loc.country = ll.country;
      if (ll.timeZone)   loc.timeZone = ll.timeZone;
    }
  }
  // Asset's own latestLocation.geoPoint as a secondary source.
  if (loc.latitude == null) {
    const gp = assetFull && assetFull.latestLocation && assetFull.latestLocation.geoPoint;
    if (gp && (gp.latitude != null || gp.lat != null)) {
      loc.latitude  = gp.latitude  != null ? gp.latitude  : gp.lat;
      loc.longitude = gp.longitude != null ? gp.longitude : gp.lng;
    }
  }
  // Domicile fallback coords if GPS still missing.
  if (loc.latitude == null && opts && opts.domicile) {
    let DOM = null;
    try { DOM = require('./aap_create_wr').DOMICILE_COORDS; } catch (_) {}
    const d = DOM && (DOM[opts.domicile] || DOM[String(opts.domicile).toUpperCase()]);
    if (d) { loc.latitude = d.latitude; loc.longitude = d.longitude; }
  }
  // VRE rejects null coordinates. As a last resort send 0,0 (the request still
  // forms; geofence rules simply won't match, which is acceptable for Phase 1).
  if (loc.latitude == null) loc.latitude = 0;
  if (loc.longitude == null) loc.longitude = 0;
  return loc;
}

// ── LIVE GEOFENCE (API-first) ────────────────────────────────────────────────
// API replacement for geofence_scraper.js. The DOM scraper loaded the Fleet
// Monitoring page, waited 8s for the React table, scrolled virtualized rows and
// scraped { equipmentId, geofence, latLong }. But the v2 asset search already
// returns geoFences + geoPoint for EVERY unit in a single bulk call (the same
// BULK_FIELDS the fleet grid uses). So this gets the live geofence + GPS for the
// whole fleet via JSON — no browser, no 8s wait, no virtualized-scroll hacks —
// and writes the SAME cache shape the scraper did, so every consumer is unchanged.
//
// Returns { ok, count, units: [{ equipmentId, geofence, latLong }] }.
function _firstGeofenceName(g) {
  if (Array.isArray(g) && g.length) {
    const g0 = g[0];
    return (g0 && (g0.name || g0.geofenceName)) || (typeof g0 === 'string' ? g0 : '') || '';
  }
  return '';
}
function _latLongStr(geoPoint) {
  if (!geoPoint) return '';
  const lat = geoPoint.latitude != null ? geoPoint.latitude : geoPoint.lat;
  const lng = geoPoint.longitude != null ? geoPoint.longitude : (geoPoint.lng != null ? geoPoint.lng : geoPoint.lon);
  if (lat == null || lng == null) return '';
  const n = (v) => (typeof v === 'number' ? v.toFixed(6) : String(v));
  return n(lat) + ', ' + n(lng);
}

async function getFleetGeofencesViaApi(opts = {}) {
  // Same domicile filter resolution the fleet build uses.
  let filters = opts.domiciles;
  if (!filters) {
    try {
      const store = require('../store');
      const s = store.load('settings', {});
      filters = (s.domiciles && s.domiciles.length) ? s.domiciles
        : require('../config/defaults').DEFAULT_DOMICILES;
    } catch (_) { filters = []; }
  }
  const filterVals = (filters || []).map((d) => String(d).trim().toUpperCase());
  // IMPORTANT: 'assetType' MUST be in fieldsToReturn. The v2 asset search 500s
  // ("Cannot invoke String.equals ... assetType is null") when assetType is
  // filtered on but NOT requested back — confirmed live 2026-10-19 (identical
  // fieldFilters returned 150 assets WITH assetType in fieldsToReturn, but 500
  // without it).
  const FIELDS = ['assetType', 'displayName', 'lifecycleState', 'geoFences',
    'yardBuildingID', 'latestLocationTimestamp', 'geoPoint'];

  // The v2 asset search REQUIRES an assetType fieldFilter (a missing/null
  // assetType returns HTTP 500 "Cannot invoke String.equals ... assetType is
  // null"). DEFAULT_ASSET_SEARCH_REQUEST carries that filter, but our per-call
  // fieldFilters shallow-overwrite it — so we must MERGE our domicile/operator
  // filter WITH the base assetType filter, not replace it.
  let baseAssetTypeFilter = [{ key: 'assetType', values: ['tractor', 'boxTruck'] }];
  try {
    const base = require('./aap_longdwell').DEFAULT_ASSET_SEARCH_REQUEST;
    if (base && Array.isArray(base.fieldFilters)) {
      const at = base.fieldFilters.filter((f) => f && f.key === 'assetType');
      if (at.length) baseAssetTypeFilter = at;
    }
  } catch (_) { /* fall back to the hardcoded assetType filter above */ }

  const byEquip = new Map();    // equipmentId -> { equipmentId, geofence, latLong }
  // Union of domicileSite- and operator-matched assets (same scope as the grid).
  for (const key of ['domicileSite', 'operator']) {
    for (let page = 0; page < (opts.maxPages || 60); page++) {
      let res;
      try {
        const fieldFilters = baseAssetTypeFilter.concat(
          filterVals.length ? [{ key, values: filterVals }] : []
        );
        res = await searchAssets({
          from: page * 150,
          fieldFilters,
          fieldsToReturn: FIELDS,
        });
      } catch (e) {
        logger.warn('[geofence-api] asset search failed (' + key + ' p' + page + '): ' + e.message);
        break;
      }
      const list = (res && res.assets) || [];
      if (!list.length) break;
      for (const a of list) {
        const asset = (a && a.asset) || {};
        const equipmentId = asset.displayName || asset.equipmentId || '';
        if (!equipmentId) continue;
        const ll = a.latestLocation || asset.latestLocation || {};
        const geofence = _firstGeofenceName(ll.geoFences) || _firstGeofenceName(asset.geoFences)
          || _firstGeofenceName(a.geoFences) || ll.geofenceName || ll.yardBuildingID
          || asset.yardBuildingID || '';
        const latLong = _latLongStr(ll.geoPoint || asset.geoPoint || a.geoPoint);
        // Keep the first (or upgrade if we later find coordinates for a unit that had none).
        const prev = byEquip.get(equipmentId);
        if (!prev) byEquip.set(equipmentId, { equipmentId, geofence, latLong });
        else {
          if (!prev.geofence && geofence) prev.geofence = geofence;
          if (!prev.latLong && latLong) prev.latLong = latLong;
        }
      }
    }
  }
  const units = Array.from(byEquip.values());
  logger.info('[geofence-api] resolved ' + units.length + ' units (geofence + GPS) via JSON API — no browser');
  return { ok: true, count: units.length, units, source: 'aap-api' };
}

// Build the CREATE_WORK_ORDER_BODY from a wizard payload + resolved asset.
// vendorCode is 'UNASSIGNED' for Phase 1 or the confirmed code for Phase 2.
function _buildWoBody(opts, assetFull, vendorCode) {
  const now = Date.now();
  // Match the wizard: whole-second ISO (no millis), needBy = now + 4h.
  const nowIso   = new Date(Math.floor(now / 1000) * 1000).toISOString();
  const needByIso = new Date(Math.floor(now / 1000) * 1000 + 4 * 3600 * 1000).toISOString();
  const aaid = opts.aaid || _aaidFromUrl(opts.assetUrl);

  // The WR modal submits AVM codes (area=L1, subcategory=L2, subSubcategory=L3).
  // AAP stores the text it is sent, so send the display text like the wizard:
  // the AVM tree displayName, else underscores -> spaces; tire positions stay
  // as codes. TOW (not an avmCode) passes through as level1='TOW'.
  const suggestedItems = require('./avm-text').suggestedItemsFrom(opts.areaPairs);

  // AAP's CreateRepairInput.comments is a list of Comment OBJECTS, not strings
  // (confirmed by a live 500: "Cannot construct instance of Comment ... no
  // String-argument constructor ... from String value"). The service-aggregate
  // GET shows the Comment shape as { timestamp, text, createdBy, internalOnly }.
  // Build that shape. `shareWith:'internal'` -> internalOnly true.
  // createdBy is REQUIRED non-null on each Comment (confirmed by a live 400:
  // "comments.N.member.createdBy ... must not be null"). Use the contact name,
  // then the operator alias, then a safe default — never null.
  const _commentAuthor = String(opts.createdBy || opts.contactName || opts.operatorAlias || 'Fleet Ops Center').trim() || 'Fleet Ops Center';
  const comments = [];
  if (opts.comments && String(opts.comments).trim()) {
    comments.push({
      text: String(opts.comments).trim(),
      internalOnly: String(opts.shareWith || '').toLowerCase() === 'internal',
      createdBy: _commentAuthor,
      timestamp: nowIso,
    });
  }

  const urgent = String(opts.urgent || '').toLowerCase() === 'yes';
  // callType enum (confirmed live): [OFFSITE, ROADSIDE, YARD]. 'ONSITE' is NOT
  // valid. NOTE: the real AAP wizard sends the field LOWERCASE as `calltype`
  // (the 400 validator echoes it as `callType`, but the accepted request body
  // from the live wizard capture uses `calltype`). A unit at its domicile is
  // YARD; a unit away from the yard is OFFSITE. Caller may force one.
  // callType derivation (from 45 real WRs, 2026-10-19):
  //   YARD     — repair at the home yard (reportedLocation.type AMAZON_FACILITY). Default (37/45).
  //   OFFSITE  — unit is at / going to a dealer: ANY TOW, or an off-site repair
  //              (reportedLocation.type OTHER). (2/45 + the tow)
  //   ROADSIDE — a mobile vendor comes to the unit (reportedLocation.type null). (6/45)
  // A caller may force one via opts.callType. A TOW is ALWAYS OFFSITE (confirmed
  // by the hand-made tow WR). Off-site (unit away from yard) is OFFSITE.
  const _ct = String(opts.callType || opts.calltype || '').trim().toUpperCase();
  const VALID_CALLTYPES = ['OFFSITE', 'ROADSIDE', 'YARD'];
  const _isTowReq = (suggestedItems || []).some((s) => /^tow$/i.test(String(s.level1 || '')));
  const calltype = VALID_CALLTYPES.includes(_ct)
    ? _ct
    : (_isTowReq || (opts && opts.offSite) ? 'OFFSITE'
       : (opts && opts.roadside ? 'ROADSIDE' : 'YARD'));

  // Body shape mirrors the real wizard's accepted /vre/recommendation request
  // EXACTLY (captured live 2026-10-18). Key fixes vs. our earlier (rejected)
  // body: field is `calltype` (lowercase); `destination` is a full zeroed
  // object (NOT null); NO `source` field; currentLocation carries real GPS +
  // full address + timeZone. suggestedItems: see the avm-text note above.
  return {
    aaid,
    title: String(opts.title || '').slice(0, 90),
    calltype,
    currentLocation: _buildLocation(assetFull, opts),
    destination: {
      latitude: 0, longitude: 0,
      street: '', city: '', subRegion: '', country: '', postalCode: '',
    },
    urgent,
    urgencyReason: urgent ? _mapUrgencyReason(opts.urgencyReason) : null,
    tireIssue: suggestedItems.some(s => /tire/i.test(s.level1)) || false,
    assetLoaded: false,
    assetRefrigerated: false,
    arcClaimNumber: opts.arcClaim || null,
    simNumber: opts.simNumber || null,
    assetAvailableDateTime: nowIso,
    needByDateTime: needByIso,
    // damageDescription is NON-nullable (confirmed by a live 500). Never send
    // null: fall back to the title, then a safe generic string.
    damageDescription: (String(opts.issue || '').trim() ||
      String(opts.title || '').trim() ||
      'Repair requested via Fleet Ops Center'),
    comments,
    suggestedItems,
    vendor: vendorCode,
    // Preferred supplier (branch/location) the modal selected. supplierRequired
    // vendors (COX, Gabrielli, KWNE, Allegiance) need this; it was previously
    // hardcoded null, dropping the operator's supplier choice. Phase 1
    // (UNASSIGNED) still sends null — a recommendation has no supplier yet.
    supplierId: (vendorCode && vendorCode !== 'UNASSIGNED' && opts.supplierId) ? String(opts.supplierId) : null,
    sourceNotificationIds: null,
    source: null, // wizard sends source:null (NOT omitted, NOT a string)
    severity: urgent ? 'HIGH' : 'LOW',
    relatedAsset: null,
  };
}

// Read the recommended vendor from a VRE recommendation response.
function _readRecommendation(resp) {
  const rec = resp && resp.recommendation;
  const vendors = (rec && Array.isArray(rec.vendors)) ? rec.vendors : [];
  const top = vendors[0] || null;
  return {
    vendor: top ? (top.vendor || '') : '',
    ruleName: rec ? (rec.ruleName || '') : '',
    autoAssignable: rec ? !!rec.autoAssignable : false,
    vendors: vendors.map(v => v && v.vendor).filter(Boolean),
    raw: rec || null,
  };
}

// Contact Book: remember each site's recommended vendor (passive; reads only what this call already
// received, never makes a VRE call, never throws, never blocks the caller).
function _captureSiteVendor(assetFull, opts, rec) {
  try {
    const at = (assetFull && assetFull.asset && assetFull.asset.attributesText) || {};
    const o = opts || {};
    const area = (Array.isArray(o.areaPairs) && o.areaPairs[0] && o.areaPairs[0].area) || '';
    require('../dealers/site-vendors').note({
      site: at.domicileSite || o.domicile || o.site || '',
      unitId: (assetFull && assetFull.asset && assetFull.asset.displayName) || o.unitNumber || o.equipmentId || '',
      area,
      vendor: rec && rec.vendor,
      ruleName: rec && rec.ruleName,
      autoAssignable: !!(rec && rec.autoAssignable),
      source: 'VRE',
    });
  } catch (_) { /* capture is best effort */ }
}
/**
 * createWorkOrder(opts) — build + submit an UNPLANNED/ACTIVE work order.
 *
 * opts (from the WR wizard payload, plus a few resolved fields):
 *   assetUrl | aaid        the unit's /v2/asset/<aaid> URL, or bare aaid
 *   title, issue, comments
 *   areaPairs[]            [{ area, subcategory }] → suggestedItems
 *   urgent ('Yes'/'No'), urgencyReason
 *   arcClaim, simNumber
 *   domicile               site code for coord fallback
 *   offSite, locStreet/City/State/Zip   off-site address (unit away from yard)
 *   vendor                 operator's chosen vendor DISPLAY string (optional)
 *   confirmVendor          when true, run Phase 2 (commit) with `vendor`.
 *                          when false/omitted, run Phase 1 only and return the
 *                          recommendation for operator confirmation.
 *
 * Returns:
 *   Phase 1 (recommend):  { ok, phase:'recommend', recommendation:{vendor,ruleName,autoAssignable,vendors[]} }
 *   Phase 2 (commit):     { ok, phase:'commit', vendor, autoAssignable, workRequestId, raw }
 *   Not approved:         { ok:false, phase:'gated', outcome:'pending-approval'|'skipped-not-approved', id, error }
 *
 * Every commit passes the user-approval gate (src/writes/write-gate.js) first.
 * Gate opts: origin, unit, interactive (default true), userConfirmed (the WR
 * modal already showed the content and the user confirmed), aiDrafted
 * (true/false; absent = unknown), writeRef (caller reference kept on a queued item).
 */
async function createWorkOrder(opts = {}) {
  const aaid = opts.aaid || _aaidFromUrl(opts.assetUrl);
  if (!aaid) {
    throw Object.assign(new Error('createWorkOrder: no aaid (need assetUrl or aaid)'), { code: 'NO_AAID' });
  }

  // Resolve the asset once for location + VIN context (best-effort).
  let assetFull = null;
  try { assetFull = await getAsset(aaid); } catch (e) {
    logger.warn('createWorkOrder: getAsset failed, using fallback location: ' + e.message);
  }
  try {
    const _at = (assetFull && assetFull.asset && assetFull.asset.attributesText) || {};
    require('../dealers/vin-fuel').getVinFuel().noteAsset(aaid, _at.vin, _at.fuelType);
  } catch (_) { /* fuel is best effort */ }
  // Fetch the live latest GPS location (same source the wizard uses) so the VRE
  // currentLocation carries real coordinates — VRE rejects null/zero coords.
  if (opts.locationLatest == null) {
    try {
      const ll = await getLocationLatest(aaid);
      opts = { ...opts, locationLatest: ll };
    }
    catch (e) { logger.warn('createWorkOrder: getLocationLatest failed: ' + e.message); }
  }

  // Unit location = OFF SITE (Address) from the truck's live GPS (2026-10-29),
  // matching what AAP's wizard populates after On Site -> Off Site. Skipped when
  // the caller already supplied an off-site address (tow pickup) or forced a
  // call type. If the lookup fails, keep the previous yard behavior rather
  // than send an Off Site WR with a blank address.
  if (!opts.offSite && !opts.roadside && !opts.callType && !opts.calltype) {
    try {
      const llRaw = opts.locationLatest;
      const gp = (llRaw && (llRaw.geoPoint || (llRaw.location && llRaw.location.geoPoint))) ||
                 (assetFull && assetFull.latestLocation && assetFull.latestLocation.geoPoint) || null;
      const addr = gp ? await reverseGeocodeGps(gp.latitude, gp.longitude) : null;
      if (addr) {
        opts = { ...opts, offSite: true, locFromGps: true, ...addr };
        logger.info('createWorkOrder: unit location Off Site from GPS: ' + (addr.locLabel || addr.locStreet));
      } else {
        logger.warn('createWorkOrder: no GPS address for ' + aaid + ' -- keeping yard location');
      }
    } catch (e) { logger.warn('createWorkOrder: GPS address lookup failed (' + e.message + ') -- keeping yard location'); }
  }

  const wantCommit = !!opts.confirmVendor;

  if (!wantCommit) {
    // ── Phase 1: ask VRE for a vendor recommendation ──────────────────────
    const body = _buildWoBody({ ...opts, aaid }, assetFull, 'UNASSIGNED');
    const resp = await apiPut(CREATE_WO_PATH, body);
    const recommendation = _readRecommendation(resp);
    _captureSiteVendor(assetFull, opts, recommendation);
    logger.info('createWorkOrder Phase 1 (recommend) aaid=' + aaid +
      ' vendor=' + recommendation.vendor + ' rule=' + recommendation.ruleName +
      ' autoAssignable=' + recommendation.autoAssignable);
    return { ok: true, phase: 'recommend', aaid, recommendation };
  }

  // ── Phase 2: commit with the confirmed vendor ───────────────────────────
  // Resolve against the LIVE vendor-config list so we send AAP the real
  // vendorId (not a naive uppercase that VendorConfigDynamo may not have).
  const vendorCode = await _resolveVendorCode(opts.vendor);

  // RELAY WRITE APPROVAL GATE (src/writes/write-gate.js). Every commit — from
  // any caller — must be approved by the user before /createRepair is sent.
  // The gate stores exactly these resolved opts; the approved send re-enters
  // through _commitApprovedWorkOrder with a gate-issued token.
  const writeGate = require('../writes/write-gate');
  const stored = Object.assign({}, opts, { aaid, vendorCode });
  const gated = await writeGate.requestWrite({
    kind: 'createWorkOrder',
    payload: stored,
    origin: opts.origin || 'unknown',
    unit: opts.unit || opts.equipmentId || aaid,
    interactive: opts.interactive !== false,
    approvedBy: opts.userConfirmed === true ? 'wr-modal-confirm' : undefined,
    aiDrafted: typeof opts.aiDrafted === 'boolean' ? opts.aiDrafted : undefined,   // absent = unknown
    ref: opts.writeRef,
  });
  if (gated && gated.result && typeof gated.result === 'object') return gated.result;
  if (gated && gated.outcome === 'send-failed') {
    return { ok: false, phase: 'create-failed', aaid, vendor: vendorCode, error: gated.error || 'send failed' };
  }
  return {
    ok: false, phase: 'gated', aaid, vendor: vendorCode,
    outcome: (gated && gated.outcome) || 'skipped-not-approved',
    id: (gated && gated.id) || null,
    error: (gated && gated.error) || 'Not sent to Relay (approval required)',
  };
}

// Commit a gate-approved work order. `token` must be a live approval token
// issued by write-gate for this send; anything else is refused (no network).
async function _commitApprovedWorkOrder(opts, token) {
  const writeGate = require('../writes/write-gate');
  if (!writeGate.isApprovalToken(token)) {
    return { ok: false, phase: 'gated', outcome: 'skipped-not-approved', error: 'commit refused: no write-gate approval token' };
  }
  opts = opts || {};
  const aaid = opts.aaid || _aaidFromUrl(opts.assetUrl);
  if (!aaid) return { ok: false, phase: 'create-failed', error: 'no aaid' };
  let assetFull = null;
  try { assetFull = await getAsset(aaid); } catch (e) {
    logger.warn('createWorkOrder: getAsset failed, using fallback location: ' + e.message);
  }
  try {
    const _at = (assetFull && assetFull.asset && assetFull.asset.attributesText) || {};
    require('../dealers/vin-fuel').getVinFuel().noteAsset(aaid, _at.vin, _at.fuelType);
  } catch (_) { /* fuel is best effort */ }
  const vendorCode = opts.vendorCode || await _resolveVendorCode(opts.vendor);
  return _commitWorkOrder(opts, aaid, assetFull, vendorCode);
}

async function _commitWorkOrder(opts, aaid, assetFull, vendorCode) {
  // STEP A: get the VRE recommendation (read-only) — it carries the
  // recommendationInfo (groupingId/ruleName/ruleId/supplier) that the real
  // /createRepair body requires to link the recommendation to the created WR.
  const recoResp = await apiPut(CREATE_WO_PATH, _buildWoBody({ ...opts, aaid }, assetFull, 'UNASSIGNED'));
  const recommendation = _readRecommendation(recoResp);
  _captureSiteVendor(assetFull, opts, recommendation);

  // STEP B: build + POST the REAL create body to /createRepair, with a bounded
  // SELF-HEALING loop: if AAP rejects a specific field (its 400s name the field
  // path, e.g. "comments.1.member.createdBy must not be null"), apply a
  // deterministic correction and retry. If it still can't be fixed, return a
  // PRECISE diagnosis of where it got stuck — never a generic "failed".
  const createBody = _buildCreateRepairBody({ ...opts, aaid }, assetFull, vendorCode, recoResp);
  const healed = await _postCreateRepairWithHealing(createBody, { aaid, vendorCode, vendorName: opts.vendor });
  if (!healed.ok) {
    logger.warn('createWorkOrder: /createRepair could not be healed — stuck at field "' + (healed.stuckField || '?') + '"');
    return {
      ok: false, phase: 'create-failed', aaid, vendor: vendorCode, recommendation,
      stuckField: healed.stuckField || null,
      corrections: healed.corrections || [],
      error: healed.error || 'AAP /createRepair failed and could not self-correct.',
      aapMessage: healed.aapMessage || null,
      raw: healed.raw || null,
    };
  }
  const resp = healed.resp;
  const workRequestId =
    (resp && (resp.workRequestId || resp.workOrderId || resp.id ||
      (resp.workOrder && resp.workOrder.id))) || '';
  logger.info('createWorkOrder Phase 2 (createRepair) aaid=' + aaid +
    ' vendor=' + vendorCode + ' workRequestId=' + workRequestId +
    (healed.corrections && healed.corrections.length ? ' (self-corrected: ' + healed.corrections.join('; ') + ')' : ''));

  // HONESTY GUARD: no workRequestId back = the WR was NOT created. Never claim
  // success. (Should not happen now that we POST /createRepair, but keep the
  // guard so a future AAP change can't silently fake a success.)
  if (!workRequestId) {
    logger.warn('createWorkOrder: /createRepair returned no workRequestId — WR NOT created.');
    return {
      ok: false, phase: 'create-failed', aaid, vendor: vendorCode, recommendation,
      error: 'AAP /createRepair returned no work-request id — the WR was NOT created.',
      raw: resp || null,
    };
  }

  // STEP C: attach the contact/driver (separate call the wizard makes). Contact
  // is optional — a missing contact never fails the WR (it already exists).
  let driverConnection = null;
  const _contactName = String(opts.contactName || '').trim();
  // NORMALIZE the phone the SAME way the proven wizard path does
  // (aap_create_wr.js): strip everything except digits and dashes. Sending a
  // raw "(716) 614-2167" made AAP's createDriverConnection drop/not-store the
  // number (confirmed: the number wasn't landing on the WR). The working path
  // sends "7166142167" / "1-716..." — digits + dashes only.
  const _contactPhone = toAapPhone(opts.contactPhone);
  if (_contactName || _contactPhone) {
    try {
      driverConnection = await apiPost(CREATE_DRIVER_CONNECTION_PATH, {
        workRequestId,
        driverName: _contactName || 'Fleet Ops Center',
        driverPhoneNumber: _contactPhone || null,
        aaid,
      });
      logger.info('createWorkOrder: attached contact to WR ' + workRequestId + ' (driver=' + (_contactName || 'Fleet Ops Center') + ', phone=' + (_contactPhone || 'none') + ')');
    } catch (e) {
      logger.warn('createWorkOrder: createDriverConnection failed (non-fatal, WR exists): ' + e.message);
      driverConnection = { ok: false, error: e.message };
    }
  }

  // STEP D: upload attachments to the just-created WR (best-effort).
  let attachmentResults = null;
  if (workRequestId && Array.isArray(opts.attachments) && opts.attachments.length) {
    try {
      attachmentResults = await uploadWrAttachments(workRequestId, opts.attachments, { vendor: vendorCode });
    } catch (e) {
      logger.warn('createWorkOrder: attachment upload batch failed: ' + e.message);
      attachmentResults = [{ ok: false, error: e.message }];
    }
  }

  return {
    ok: true,
    phase: 'commit',
    aaid,
    vendor: vendorCode,
    autoAssignable: recommendation.autoAssignable,
    workRequestId,
    suggestedItemIds: (resp && resp.suggestedItemIds) || [],
    driverConnection,
    attachments: attachmentResults,
    raw: resp || null,
  };
}

// ── SELF-HEALING /createRepair ──────────────────────────────────────────────
// Posts the create body and, when AAP rejects a SPECIFIC field (its 400/500
// validation errors name the offending JSON path), applies a deterministic
// correction and retries — bounded. If it still fails, returns a precise
// diagnosis of WHERE it got stuck (field + AAP message + what it tried) so the
// caller/operator sees exactly what to fix instead of a generic error.
//
// Returns { ok:true, resp, corrections[] } or
//         { ok:false, stuckField, aapMessage, corrections[], error, raw }.
// Recognize AAP BUSINESS-RULE rejections — legitimate "can't do that" 400s that
// are NOT body/field errors and must NOT be retried or framed as "stuck". Returns
// { reason, message } (a clean user-facing message) or null if not a known rule.
function _classifyCreateBusinessError(msg) {
  const m = String(msg || '');
  // Duplicate open WR against the same asset+vendor (confirmed live 2026-10-19):
  //   "There are existing open DAMAGE work requests against this asset: <aaid>
  //    and vendor: <V>, that prevents opening a new request"
  if (/existing open .*work requests? against this asset/i.test(m)) {
    const vm = m.match(/vendor:\s*([A-Za-z0-9_\- ]+?)(?:,|\s+that|\s*$)/i);
    const vendor = vm ? vm[1].trim() : '';
    return {
      reason: 'duplicate-open-wr',
      message: 'This unit already has an OPEN work request' + (vendor ? ' with vendor ' + vendor : '') +
        '. AAP will not open a second one until that WR is closed or cancelled. Open the existing WR instead of creating a new one.',
    };
  }
  // Asset not eligible / wrong lifecycle for a WR.
  if (/asset is not (eligible|available)|cannot create .*for an? (active|retired|disposed)/i.test(m)) {
    return { reason: 'asset-ineligible', message: 'AAP will not accept a work request for this asset in its current state: ' + m.replace(/^AAP API \d+:\s*/, '').slice(0, 220) };
  }
  // Vendor not enabled for WR creation.
  if (/vendor .*(not enabled|not eligible|does not support).*work request/i.test(m)) {
    return { reason: 'vendor-not-wr-enabled', message: 'The selected vendor is not enabled for work-request creation in AAP. Pick a different vendor.' };
  }
  return null;
}

const _CREATE_HEAL_MAX = 4;
async function _postCreateRepairWithHealing(body, ctx) {
  ctx = ctx || {};
  let current = body;
  const corrections = [];
  let lastErr = null;
  for (let attempt = 0; attempt <= _CREATE_HEAL_MAX; attempt++) {
    try {
      const resp = await apiPost(CREATE_REPAIR_PATH, current);
      return { ok: true, resp, corrections };
    } catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || '');
      // Only self-heal AAP validation errors (4xx with a field detail). A
      // 401/403 session error or a network error is NOT a body problem — stop.
      if (e && e.code === 'MIDWAY_SESSION_INVALID') {
        return { ok: false, stuckField: null, aapMessage: msg, corrections, error: 'AAP session rejected — re-auth needed (not a body fix).' };
      }

      // VENDOR CONFIG mismatch (confirmed live): AAP 400 "Could not load
      // VendorConfigDynamo with id AMERIT". The vendor code we sent is not a
      // real vendorId in AAP's config store. Re-resolve it against the LIVE
      // vendor-config list and retry with the correct id. Force-refresh the
      // cache first in case it was stale.
      const vcm = msg.match(/VendorConfigDynamo with id\s+([A-Za-z0-9_\- ]+)/i);
      if (vcm && attempt < _CREATE_HEAL_MAX) {
        const badCode = vcm[1].trim();
        try { await getVendorConfigs({ force: true }); } catch (_) {}
        // Resolve from the original human vendor name if we have it; else from the bad code.
        const resolved = await _resolveVendorCode(ctx.vendorName || badCode);
        if (resolved && resolved !== 'UNASSIGNED' && resolved.toUpperCase() !== badCode.toUpperCase()) {
          const b = JSON.parse(JSON.stringify(current || {}));
          b.vendor = resolved;
          if (b.recommendationInfo && b.recommendationInfo.vendor !== undefined) b.recommendationInfo.vendor = resolved;
          current = b;
          corrections.push('re-resolved vendor "' + badCode + '" -> "' + resolved + '" from live vendor config');
          logger.info('[create-heal] vendor "' + badCode + '" invalid — re-resolved to "' + resolved + '", retrying');
          if (ctx) ctx.vendorCode = resolved;
          continue;
        }
        // Couldn't find a better code — surface a precise, actionable diagnosis.
        return {
          ok: false, stuckField: 'vendor', aapMessage: msg.slice(0, 600), corrections,
          error: 'Vendor code "' + badCode + '" is not a valid AAP vendor. It was not found in the live vendor-config list — pick the vendor from the dropdown (which is sourced from AAP) rather than typing it.',
        };
      }

      // AAP BUSINESS RULES — not a body/field problem and NOT self-fixable.
      // These are legitimate "no, you can't do that" responses from AAP. Surface
      // a clean, plain-English message (NOT "stuck at /createRepair ... could not
      // be mapped to a field", which makes a normal rule look like a crash).
      const biz = _classifyCreateBusinessError(msg);
      if (biz) {
        logger.info('[create-heal] AAP business rule (not a bug): ' + biz.reason);
        return { ok: false, businessRule: true, stuckField: null, aapMessage: msg.slice(0, 600), corrections, error: biz.message };
      }

      const field = _parseAapErrorField(msg);
      logger.warn('[create-heal] attempt ' + attempt + ' failed; AAP field="' + (field || '?') + '" msg=' + msg.slice(0, 180));
      if (!field || attempt >= _CREATE_HEAL_MAX) {
        return {
          ok: false,
          stuckField: field || null,
          aapMessage: msg.slice(0, 600),
          corrections,
          error: field
            ? ('Stuck at /createRepair field "' + field + '" — AAP rejected it and no deterministic fix is known after ' + corrections.length + ' correction(s).')
            : ('Stuck at /createRepair — AAP error could not be mapped to a field: ' + msg.slice(0, 200)),
          raw: (e && e.raw) || null,
        };
      }
      const fix = _correctCreateRepairField(current, field, msg);
      if (!fix.changed) {
        // We recognized the field but have no correction for this case — stop
        // with a precise diagnosis rather than loop pointlessly.
        return {
          ok: false, stuckField: field, aapMessage: msg.slice(0, 600), corrections,
          error: 'Stuck at /createRepair field "' + field + '" — recognized but no self-correction available.',
        };
      }
      current = fix.body;
      corrections.push(fix.note);
      logger.info('[create-heal] applied correction: ' + fix.note + ' — retrying');
    }
  }
  return { ok: false, stuckField: null, aapMessage: String((lastErr && lastErr.message) || ''), corrections, error: 'exhausted create-repair retries' };
}

// Parse the offending JSON field path out of an AAP validation error message.
// Handles both styles seen live:
//   Jackson: 'reference chain: ...CreateRepairInput["comments"]->ArrayList[0]'
//            and '...for JSON property damageDescription ...'
//   AWS val: "Value null at 'workRequestInput.comments.1.member.createdBy' ..."
function _parseAapErrorField(msg) {
  if (!msg) return null;
  // AWS-style: at 'workRequestInput.<path>'
  let m = msg.match(/at '([^']+)'/);
  if (m) {
    // Normalize workRequestInput.comments.1.member.createdBy -> comments.createdBy
    return m[1].replace(/^workRequestInput\./, '').replace(/\.\d+\.member/g, '').replace(/\.\d+/g, '');
  }
  // Jackson "for JSON property X"
  m = msg.match(/JSON property ["']?([A-Za-z0-9_]+)["']?/);
  if (m) return m[1];
  // Jackson reference chain: ...model.X["field"]->...["sub"]
  const chain = [...msg.matchAll(/\["([A-Za-z0-9_]+)"\]/g)].map((x) => x[1]);
  if (chain.length) return chain.join('.');
  return null;
}

// Apply a DETERMINISTIC correction for a known-bad field. Returns
// { changed, body, note }. Only known, safe fixes — never invents values that
// change the WR's meaning (e.g. it won't fabricate a vendor); it fills
// required-but-empty structural fields with safe defaults the wizard uses.
function _correctCreateRepairField(body, field, msg) {
  const b = JSON.parse(JSON.stringify(body || {}));
  const nullish = /must not be null|non-nullable|missing \(therefore NULL\)|may not be (null|empty)|Cannot construct/i.test(msg);
  const f = String(field || '');
  // comments.* — each Comment needs non-null text/createdBy/timestamp/externalConsumers
  if (/^comments(\.|$)/.test(f)) {
    b.comments = (Array.isArray(b.comments) ? b.comments : []).map((c) => ({
      text: (c && c.text) || '(no comment provided)',
      internalOnly: !!(c && c.internalOnly),
      externalConsumers: Array.isArray(c && c.externalConsumers) ? c.externalConsumers : [],
      timestamp: (c && c.timestamp) || new Date().toISOString(),
      createdBy: (c && String(c.createdBy || '').trim()) || 'Fleet Ops Center',
    }));
    return { changed: true, body: b, note: 'normalized comments[] (text/createdBy/timestamp/externalConsumers non-null)' };
  }
  if (/damageDescription/i.test(f) && nullish) {
    b.damageDescription = String(b.damageDescription || b.title || 'Repair requested via Fleet Ops Center').trim() || 'Repair requested via Fleet Ops Center';
    return { changed: true, body: b, note: 'set non-null damageDescription' };
  }
  if (/^suggestedItems/i.test(f)) {
    b.suggestedItems = (Array.isArray(b.suggestedItems) ? b.suggestedItems : []).filter((s) => s && s.level1).map((s) => ({ level1: s.level1 || '', level2: s.level2 || '', level3: s.level3 || '' }));
    if (!b.suggestedItems.length) return { changed: false, body: b, note: '' };
    return { changed: true, body: b, note: 'normalized suggestedItems[]' };
  }
  if (/recommendationInfo/i.test(f) && nullish) {
    b.recommendationInfo = b.recommendationInfo || {};
    for (const k of ['vendor', 'ruleName', 'groupingId', 'ruleId']) if (b.recommendationInfo[k] === undefined) b.recommendationInfo[k] = null;
    if (b.recommendationInfo.recommendationOverridden === undefined) b.recommendationInfo.recommendationOverridden = false;
    return { changed: true, body: b, note: 'filled recommendationInfo required keys' };
  }
  if (/supplierId/i.test(f) && nullish) {
    // supplierId required but null: can't invent a branch — only fixable if the
    // recommendation gave one. Leave for diagnosis (handled by caller).
    return { changed: false, body: b, note: '' };
  }
  if (/urgencyReason/i.test(f) && nullish) {
    // urgent true but reason null -> a safe default; if not urgent, null is fine.
    if (b.urgent) { b.urgencyReason = b.urgencyReason || 'DEA_ASSET_SHORTAGE'; return { changed: true, body: b, note: 'set default urgencyReason (urgent)' }; }
    return { changed: false, body: b, note: '' };
  }
  if ((/currentLocation/i.test(f)) && nullish) {
    b.currentLocation = b.currentLocation || {};
    if (b.currentLocation.latitude == null) b.currentLocation.latitude = 0;
    if (b.currentLocation.longitude == null) b.currentLocation.longitude = 0;
    if (!b.currentLocation.country) b.currentLocation.country = 'United States';
    if (!b.currentLocation.timeZone) b.currentLocation.timeZone = 'America/New_York';
    return { changed: true, body: b, note: 'filled currentLocation required coords/country/timeZone' };
  }
  // Generic: a top-level scalar required-but-null we can safely blank-fill.
  if (nullish && /^[A-Za-z0-9_]+$/.test(f) && (f in b) && b[f] == null) {
    b[f] = (f.toLowerCase().includes('date') ? new Date().toISOString() : '');
    return { changed: true, body: b, note: 'set non-null default for ' + f };
  }
  return { changed: false, body: b, note: '' };
}

// Build the REAL /createRepair request body (captured live from the AAP wizard
// 2026-10-19). It extends the recommendation body with: comments carrying
// externalConsumers[], the chosen vendor+supplierId, and a recommendationInfo
// block (groupingId/ruleName/ruleId/supplier) copied from the VRE response so
// AAP links the created WR to its recommendation. recoResp is the raw VRE
// recommendation response (for recommendationInfo); may be null.
function _buildCreateRepairBody(opts, assetFull, vendorCode, recoResp) {
  const base = _buildWoBody(opts, assetFull, vendorCode);
  // Enrich currentLocation with the yard/geofence fields the wizard's
  // /createRepair body carries (geofenceName/code/type + yardLocation +
  // deviceTelemetryData). Best-effort from locationLatest/asset; the base
  // lat/long/address stay as-is. Missing geofence fields are sent as the
  // wizard does (nulls), which AAP accepts.
  const currentLocation = Object.assign({}, base.currentLocation);
  // OFF-SITE / TOW-PICKUP GUARD (2026-10-19): when the caller marked this
  // off-site (opts.offSite — e.g. a return-to-yard tow where the unit is sitting
  // at the DEALER, not its home yard), the base currentLocation already carries
  // the correct pickup address from _buildLocation. DO NOT overwrite it with the
  // unit's live-GPS yard geofence — that was the bug: a tow for 321963 at
  // TransEdge Allentown got stamped with the live geofence "116FCLGQY_ITR" +
  // GPS, clobbering the pickup address. Skip the yard enrichment entirely here.
  const _offSite = !!(opts && opts.offSite);
  if (_offSite) {
    // Unit is away from its yard (tow pickup / off-site). Keep the pickup address
    // from _buildLocation; record it as yardLocation and clear the yard-geofence
    // fields so we don't claim it's at a known Amazon yard.
    const addrParts = [currentLocation.street, currentLocation.city, currentLocation.subRegion].filter(Boolean).join(', ');
    currentLocation.yardLocation = addrParts || currentLocation.yardLocation || null;
    // OFFSITE reportedLocation.type is "OTHER" with a human name (confirmed from
    // the hand-made tow WR: code/geofenceName = the dealer name, type=OTHER).
    if (opts.locFromGps) {
      // GPS-derived Off Site (2026-10-29): "Location:" must be WHERE THE TRUCK
      // IS, never the vendor. Inside an Amazon yard geofence -> that yard
      // (domicile name first, e.g. "ROC5"); otherwise the street address.
      currentLocation.code = _yardGeofenceAtGps(opts) || currentLocation.street || addrParts || 'Off-site';
    } else {
      // Typed pickup address (tow): name it after the pickup street, never
      // the vendor (2026-10-29 — user: the vendor should not be the location).
      currentLocation.code = currentLocation.street || addrParts || 'Off-site';
    }
    currentLocation.geofenceName = currentLocation.code;
    currentLocation.type = 'OTHER';
    currentLocation.deviceTelemetryData = { engineHours: null, odometer: null };
    try { logger.info('[create-wr] off-site location (type=OTHER): ' + (addrParts || '(address)')); } catch (_) {}
  }
  try {
    if (_offSite) throw '__skip_yard__';   // skip yard enrichment when off-site
    const llRaw = opts && opts.locationLatest;
    const ll = (llRaw && (llRaw.location || llRaw)) || {};
    const gfArr = (ll.geoFences || (assetFull && assetFull.geoFences)) || [];
    // Pick the YARD/FACILITY geofence — NOT just geoFences[0], which is often a
    // shuttle route or region (confirmed live for B62049: [0]="SNY8-SHUTTLE",
    // but the real yard is "ROC5" / "ROC5-MMRO"). Preference order:
    //   1) the geofence whose name matches the unit's domicile site code
    //      (e.g. domicile "ROC5" → geofence "ROC5" or "ROC5-MMRO"/"ROC5-...")
    //   2) a maintenance/yard facility geofence (*-MMRO)
    //   3) an Amazon SortCenter-category geofence
    //   4) a short all-caps site-style code (<=6 chars, letters+digits, no
    //      spaces/underscores — e.g. "ABE40", "ROC5") — excludes
    //      route/region names like "SNY8-SHUTTLE" or "250_SHEPARD_RD"
    //   5) fall back to the first geofence (previous behavior)
    const gfList = Array.isArray(gfArr) ? gfArr.filter(Boolean) : [];
    const nm = (g) => String((g && (g.name || g.geofenceName)) || '');
    const dom = String(opts.domicile || '').trim().toUpperCase();
    const isSiteCode = (s) => /^[A-Z]{2,4}\d{0,3}$/.test(s) || /^[A-Z]{3,4}\d-MMRO$/i.test(s);
    // EXACT domicile name first (2026-10-29): AAP lists "ROC5-MMRO" before
    // "ROC5" for B62049, so a prefix-only match picked ROC5-MMRO.
    let gf =
      (dom && gfList.find((g) => nm(g).toUpperCase() === dom)) ||
      (dom && gfList.find((g) => { const n = nm(g).toUpperCase(); return n === dom || n.startsWith(dom + '-') || n.startsWith(dom); })) ||
      gfList.find((g) => /-MMRO$/i.test(nm(g))) ||
      gfList.find((g) => /sortcenter/i.test(String(g && g.category || ''))) ||
      gfList.find((g) => isSiteCode(nm(g).toUpperCase())) ||
      (gfList.length ? gfList[0] : null);
    currentLocation.yardLocation = ll.yardLocation || (assetFull && assetFull.yardLocation) || (gf ? nm(gf) : null);
    currentLocation.yardLocationType = ll.yardLocationType || (assetFull && assetFull.yardLocationType) || null;
    currentLocation.geofenceName = (gf && (gf.name || gf.geofenceName)) || null;
    currentLocation.code = (gf && gf.code) || (gf ? nm(gf) : null) || opts.domicile || null;
    currentLocation.type = (gf && gf.type) || 'AMAZON_FACILITY';
    currentLocation.deviceTelemetryData = { engineHours: null, odometer: null };
    try { logger.info('[create-wr] yard geofence selected for ' + (opts.aaid || '?') + ': "' + currentLocation.geofenceName + '" (from ' + gfList.length + ' geofences; domicile=' + (dom || 'n/a') + ')'); } catch (_) {}
  } catch (_) { /* keep the base location */ }
  // comments need externalConsumers:[] (the wizard always sends it).
  const comments = (base.comments || []).map((c) => ({
    text: c.text,
    internalOnly: c.internalOnly,
    externalConsumers: [],
    timestamp: c.timestamp,
    createdBy: c.createdBy,
  }));
  // recommendationInfo: pull the matching recommended vendor entry from the VRE
  // response so groupingId/ruleName/ruleId/supplier are consistent. Falls back
  // to nulls if the recommendation wasn't available.
  const rec = (recoResp && recoResp.recommendation) || {};
  const vendorsArr = Array.isArray(rec.vendors) ? rec.vendors : [];
  const chosen = vendorsArr.find((v) => _vendorCode(v.vendor) === vendorCode) || vendorsArr[0] || null;
  const supplierObj = chosen && chosen.supplier;
  const recommendationInfo = {
    vendor: (chosen && chosen.vendor) || vendorCode,
    vendorOpenWRCount: (chosen && chosen.openWorkRequestCount) != null ? chosen.openWorkRequestCount : null,
    vendorDistanceToAsset: null,
    multiVendorDecisionReason: rec.multiVendorDecisionReason || null,
    supplier: supplierObj ? ((chosen.vendor || vendorCode) + '-' + (supplierObj.name || '')) : null,
    ruleName: rec.ruleName || null,
    groupingId: rec.groupingId || null,
    ruleId: rec.ruleId || null,
    recommendationOverridden: !!opts.vendorIsOverride,
    recommendationOverrideReason: opts.overrideReason || null,
  };
  const supplierId = (vendorCode && vendorCode !== 'UNASSIGNED' && opts.supplierId)
    ? String(opts.supplierId)
    : (supplierObj && supplierObj.id) || null;

  // TOW DESTINATION (confirmed from a hand-made reference WR 2026-10-19): AAP
  // stores the tow PICKUP in reportedLocation/currentLocation and the TARGET in
  // a SEPARATE top-level `destination` object, plus `isTransloadingRequired`.
  // We previously sent neither — so a tow WR had no destination and the single
  // location was wrong. Build `destination` from the tow-to address (the home
  // yard for a return tow). type AMAZON_FACILITY + code=domicile when going to a
  // yard; OTHER when a free address.
  const _isTow = (base.suggestedItems || []).some((s) => /^tow$/i.test(String(s.level1 || '')));
  let destination = null;
  if (_isTow) {
    const dStreet = opts.towToStreet || '';
    const dCity = opts.towToCity || '';
    const dState = opts.towToState || '';
    const dZip = opts.towToZip || '';
    const dir = String(opts.towDirection || '').toLowerCase();
    // Return-to-yard / yard-to-yard: destination is a known Amazon yard (the
    // unit's domicile). To-dealer: destination is the dealer address (OTHER).
    const toYard = (dir === 'return-to-yard' || dir === 'yard-to-yard');
    const domCode = String(opts.domicile || '').trim().toUpperCase();
    if (dStreet || dCity) {
      destination = {
        code: toYard ? (domCode || null) : (opts.vendor ? String(opts.vendor).split(' (')[0] : null),
        type: toYard ? 'AMAZON_FACILITY' : 'OTHER',
        geofenceName: toYard ? (domCode || null) : null,
        latitude: null, longitude: null,
        yardLocation: null, yardLocationType: null,
        street: dStreet, city: dCity, subRegion: dState, country: 'US',
        postalCode: dZip, timeZone: null, deviceTelemetryData: null,
      };
    }
  }

  return {
    aaid: base.aaid,
    title: base.title,
    calltype: base.calltype,
    currentLocation,
    destination: destination,                       // tow target (null for non-tow)
    isTransloadingRequired: _isTow ? !!opts.transloadingRequired : false,
    urgent: base.urgent,
    urgencyReason: base.urgencyReason,
    tireIssue: base.tireIssue,
    assetLoaded: base.assetLoaded,
    assetRefrigerated: base.assetRefrigerated,
    arcClaimNumber: base.arcClaimNumber,
    simNumber: base.simNumber,
    assetAvailableDateTime: base.assetAvailableDateTime,
    needByDateTime: base.needByDateTime,
    damageDescription: base.damageDescription,
    suggestedItems: base.suggestedItems,
    comments,
    vendor: vendorCode,
    supplierId,
    sourceNotificationIds: null,
    source: null,
    severity: base.severity,
    recommendationInfo,
    copiedFromWorkRequestId: opts.copiedFromWorkRequestId || null,
    dvirId: opts.dvirId || null,
    relatedAsset: null,
    campaign: null,
    maintenanceTypes: null,
  };
}

// ── VRE Phase-1 recommendation MATRIX (diagnostic, commits NOTHING) ─────────
// Exercises the live VRE recommendation endpoint across the full combination
// matrix a user can produce in the WR modal — urgent/non-urgent, tires, tow,
// multi-area, and (when a real L1/L2 tree is available) real avmCode display
// names — WITHOUT creating any work order (every call is Phase 1,
// vendor:'UNASSIGNED'). Returns one row per scenario with the recommended
// vendor / rule / autoAssignable (or the error), so we can confirm the whole
// matrix works in one run. opts: { assetUrl|aaid, domicile, assetType }.
async function vreRecommendMatrix(opts = {}) {
  const aaid = opts.aaid || _aaidFromUrl(opts.assetUrl);
  if (!aaid) throw Object.assign(new Error('vreRecommendMatrix: no aaid'), { code: 'NO_AAID' });

  // Scenarios use DISPLAY names for suggestedItems (confirmed correct live:
  // "Chassis", "Check Engine Light", "Tires", etc. — not avmCodes).
  const scenarios = [
    { label: 'single area, non-urgent',   areaPairs: [{ area: 'Check Engine Light', subcategory: 'CEL Engine Position' }], urgent: 'No'  },
    { label: 'single area, URGENT',       areaPairs: [{ area: 'Check Engine Light', subcategory: 'CEL Engine Position' }], urgent: 'Yes', urgencyReason: 'DEA - Asset Shortage' },
    { label: 'multi-area, non-urgent',    areaPairs: [{ area: 'Chassis', subcategory: 'Reservoir and Lines' }, { area: 'Check Engine Light', subcategory: 'CEL Engine Position' }], urgent: 'No' },
    { label: 'TIRES, non-urgent',         areaPairs: [{ area: 'Tires', subcategory: 'Steer Left' }], urgent: 'No'  },
    { label: 'TIRES, URGENT',             areaPairs: [{ area: 'Tires', subcategory: 'Steer Left' }], urgent: 'Yes', urgencyReason: 'DEA - Asset Shortage' },
    { label: 'TOW, urgent (passthrough)', areaPairs: [{ area: 'TOW', subcategory: 'MECHANICAL ISSUE' }], urgent: 'Yes', urgencyReason: 'DEA - Asset Shortage' },
    { label: 'Brakes, non-urgent',        areaPairs: [{ area: 'Brakes', subcategory: 'Air Brake Assembly' }], urgent: 'No' },
    { label: 'no area (bare rec)',        areaPairs: [], urgent: 'No' },
  ];

  logger.info('[vre-matrix] starting ' + scenarios.length + ' scenarios for ' + aaid + ' (Phase 1 only — NOTHING committed)');
  const rows = [];
  for (const s of scenarios) {
    try {
      const rec = await createWorkOrder({
        assetUrl: opts.assetUrl, aaid,
        title: 'VRE matrix: ' + s.label,
        issue: 'recommendation test — not submitted',
        areaPairs: s.areaPairs,
        urgent: s.urgent,
        urgencyReason: s.urgencyReason,
        confirmVendor: false, // Phase 1 ONLY
      });
      const r = rec && rec.recommendation;
      logger.info('[vre-matrix] ✅ ' + s.label + ' → vendor=' + (r && r.vendor) +
        ' rule=' + (r && r.ruleName) + ' autoAssignable=' + (r && r.autoAssignable));
      rows.push({ scenario: s.label, ok: true, vendor: r && r.vendor, ruleName: r && r.ruleName, autoAssignable: r && r.autoAssignable });
    } catch (e) {
      const msg = (e && e.message) || String(e);
      logger.warn('[vre-matrix] ✗ ' + s.label + ' → ' + msg.slice(0, 300));
      rows.push({ scenario: s.label, ok: false, error: msg.slice(0, 400) });
    }
  }
  const okCount = rows.filter((r) => r.ok).length;

  // ── Override PREVIEW (read-only, commits NOTHING) ─────────────────────────
  // Shows what an OVERRIDE would do without committing: the AAP-recommended
  // vendor vs. a sample override vendor (the first wrEnabled vendor that ISN'T
  // the recommendation), and whether that override vendor requires a supplier
  // (read from the live vendor config). A real override only differs from the
  // recommendation at Phase-2 COMMIT (which creates a WR) — so this previews
  // the decision without creating anything.
  let override = null;
  try {
    const recommended = (rows.find((r) => r.ok && r.vendor) || {}).vendor || '';
    const vendors = await getVendorConfigs();
    const wrEnabled = (vendors || []).filter((v) => v && v.wrEnabled);
    const codeOf = (s) => String(s || '').split(' (')[0].trim().toLowerCase();
    const sample = wrEnabled.find((v) => codeOf(v.vendorName) !== codeOf(recommended)) || wrEnabled[0] || null;
    if (sample) {
      override = {
        recommendedVendor: recommended,
        overrideVendor: sample.vendorName,
        isOverride: codeOf(sample.vendorName) !== codeOf(recommended),
        supplierRequired: !!sample.supplierRequired,
        suppliers: Array.isArray(sample.suppliers) ? sample.suppliers : [],
        note: 'Override would COMMIT a WR with this vendor (Phase 2). Not executed here.',
      };
      logger.info('[vre-matrix] OVERRIDE PREVIEW: recommended=' + recommended +
        ' → override=' + sample.vendorName + ' (isOverride=' + override.isOverride +
        ', supplierRequired=' + override.supplierRequired + ', suppliers=' + override.suppliers.length + ')');
    }
  } catch (e) {
    logger.warn('[vre-matrix] override preview failed: ' + e.message);
  }

  logger.info('[vre-matrix] DONE ' + okCount + '/' + rows.length + ' scenarios OK\n' + JSON.stringify(rows, null, 2));
  return { ok: okCount > 0, aaid, okCount, total: rows.length, rows, override };
}

// ── WR document upload (attachments) ────────────────────────────────────────
// Reconstructed from the live AAP bundle (FileUploadPreview + doc client). The
// real 3-step flow:
//   1. POST /api/v1/doc/uploadLink  { serviceEntityIdCategory, serviceEntityId,
//        documentType, vendor, filename, fileType, maintenanceType, workState }
//      → returns { uploadLink, documentId, ... } (uploadLink = presigned S3 URL)
//   2. PUT <uploadLink>  <raw file bytes>  header Content-Type: <mime>
//   3. POST /api/v1/doc/associateDocument  { ... }  (links doc → work request)
// fileType is the extension UPPERCASED (file.type.split('/').pop().toUpperCase()
// e.g. image/png → PNG). Enum defaults (documentType/serviceEntityIdCategory/
// maintenanceType/workState) are best-effort from the bundle and logged on the
// first live run so we can lock them to reality.
const DOC_UPLOAD_LINK_PATH = '/api/v1/doc/uploadLink';
const DOC_ASSOCIATE_PATH   = '/api/v1/doc/associateDocument';

// Derive AAP's fileType token from a mime or filename. image/png → 'PNG'.
function _fileTypeToken(mimeOrName) {
  const s = String(mimeOrName || '');
  let ext = '';
  if (s.includes('/')) ext = s.split('/').pop();          // mime: image/png → png
  else if (s.includes('.')) ext = s.split('.').pop();     // name: foo.png  → png
  ext = ext.split(';')[0].trim();
  if (/jpe?g/i.test(ext)) return 'JPG';
  return ext.toUpperCase() || 'PNG';
}

// Step 1: ask AAP for a presigned upload link for one file.
// opts: { serviceEntityId (WR id, required), serviceEntityIdCategory, documentType,
//         vendor, filename, mime, maintenanceType, workState }
async function getDocumentUploadLink(opts = {}) {
  // Enum values confirmed live by AAP's validation (2026-10-18):
  //   serviceEntityIdCategory ∈ {SERVICE_EVENT_DOCUMENT, WORK_REQUEST_DOCUMENT, WORK_ORDER_DOCUMENT}
  //   documentType ∈ {PARTS, ESTIMATE, DAMAGE, ACCIDENT, OTHER, INSPECTION, COMPLIANCE, COMPLETION, ASSET_IDENTIFICATION}
  //   workState ∈ {IN_PROGRESS, COMPLETED, AFTER, FAILED, BEFORE}
  //   maintenanceType is a large PM-type enum — NOT applicable to a WR document, so omit it.
  const body = {
    serviceEntityIdCategory: opts.serviceEntityIdCategory || 'WORK_REQUEST_DOCUMENT',
    serviceEntityId:         opts.serviceEntityId || '',
    documentType:            opts.documentType || 'OTHER',
    vendor:                  opts.vendor || null,
    filename:                opts.filename || 'attachment',
    fileType:                _fileTypeToken(opts.mime || opts.filename),
    workState:               opts.workState || 'IN_PROGRESS',
  };
  // Only include maintenanceType if a caller explicitly supplies a valid one.
  if (opts.maintenanceType) body.maintenanceType = opts.maintenanceType;
  const resp = await apiPost(DOC_UPLOAD_LINK_PATH, body);
  return resp; // { uploadLink, documentId, ... }
}

// Step 2: PUT the raw file bytes to the presigned S3 URL. `bytes` is a Buffer
// or base64 string; `mime` sets the Content-Type. This goes to an arbitrary S3
// host (not AAP_ORIGIN), so it's a raw PUT via the browser page context.
async function uploadDocumentFile(uploadLink, bytes, mime) {
  if (!uploadLink) throw Object.assign(new Error('uploadDocumentFile: no uploadLink'), { code: 'NO_UPLOAD_LINK' });
  const b64 = Buffer.isBuffer(bytes) ? bytes.toString('base64') : String(bytes || '');
  // Run the PUT inside the authenticated AAP page so cookies/CSRF are present.
  const script = `(async function () {
    try {
      var bin = atob(${JSON.stringify(b64)});
      var len = bin.length, arr = new Uint8Array(len);
      for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
      var xhr = new XMLHttpRequest();
      xhr.open('PUT', ${JSON.stringify(uploadLink)}, true);
      xhr.setRequestHeader('Content-Type', ${JSON.stringify(mime || 'application/octet-stream')});
      return await new Promise(function (resolve) {
        xhr.onreadystatechange = function () {
          if (xhr.readyState === 4) resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, text: (xhr.responseText || '').slice(0, 500) });
        };
        xhr.onerror = function () { resolve({ ok: false, status: 0, netErr: true }); };
        xhr.send(arr.buffer);
      });
    } catch (e) { return { ok: false, status: -1, error: e.message }; }
  })();`;
  return _withLock(async () => {
    const page = await _ensureWindow();
    const r = await _evalWithTimeout(page, script, EVAL_REQUEST_MS);
    _scheduleTeardown();
    if (!r || !r.ok) {
      throw Object.assign(new Error('S3 upload failed: HTTP ' + (r && r.status) + (r && r.text ? ' ' + r.text : '')),
        { code: 'S3_UPLOAD_FAILED', status: r && r.status });
    }
    return r;
  });
}

// Step 3 (usually unnecessary): link an uploaded document to the work request.
// CONFIRMED LIVE 2026-10-18: the uploadLink response is just {uploadLink,
// uploadTime} with NO documentId — the association is implicit in the S3 key
// (keyed by aaid + the serviceEntityId passed to uploadLink), so uploadWrAttach-
// ments only calls this if a documentId actually comes back (it doesn't today).
async function associateDocument(opts = {}) {
  const body = {
    documentId:      opts.documentId || '',
    serviceEntityId: opts.serviceEntityId || '',
    serviceEntityIdCategory: opts.serviceEntityIdCategory || 'WORK_REQUEST_DOCUMENT',
  };
  return apiPost(DOC_ASSOCIATE_PATH, body);
}

// PRIMARY attachment path — POST /updateWorkRequest { workRequestId, images:[dataUrl] }.
// This is the SERVER-SIDE path the proven wizard flow used (aap_create_wr.js
// STEP 3): AAP accepts the base64 data URLs directly and stores them, no
// presigned-S3 PUT and no browser-cross-origin upload. The newer doc/uploadLink
// → S3 PUT path was leaving every documentStatuses entry at
// {uploadComplete:false} (confirmed live 2026-10-19 across 40 WRs — the S3 PUT
// never completed), so this is the reliable path. images is the array of
// "data:<mime>;base64,<...>" strings.
const UPDATE_WORK_REQUEST_PATH = '/api/v1/updateWorkRequest';
async function updateWorkRequestImages(workRequestId, dataUrls) {
  const images = (Array.isArray(dataUrls) ? dataUrls : []).filter((u) => typeof u === 'string' && u.startsWith('data:'));
  if (!workRequestId || !images.length) return { ok: false, error: 'no workRequestId or images' };
  const resp = await apiPost(UPDATE_WORK_REQUEST_PATH, { workRequestId, images });
  return { ok: true, resp, count: images.length };
}

// ── WR ESCALATIONS ──────────────────────────────────────────────────────────
// Feature gate: /user/details activeFeatures includes ESCALATE_SERVICE.
// Teams: live from /maintenanceConfiguration?fleetIds=<fleetId> (.escalations),
// never hard-coded. Mutate: POST /workRequest/updateEscalations via apiPost
// (which already sends anti-csrftoken-a2z). Optional deps={apiGet,apiPost} is
// the test seam — internal apiGet/apiPost calls are local bindings.
const ESCALATE_FEATURE = 'ESCALATE_SERVICE';
const CARRIER_UPDATE_ESCALATION = 'MCS_CARRIER_UPDATE_REQUEST';
const ESCALATION_COMMENT_MAX = 2000;
const UPDATE_ESCALATIONS_PATH = '/api/v1/workRequest/updateEscalations';

function _jsonish(v) {
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (_) { return v; } }
  return v;
}

function _parseEscalationOptions(resp) {
  let r = _jsonish(resp);
  if (Array.isArray(r)) r = r[0];
  const list = (r && typeof r === 'object' && Array.isArray(r.escalations)) ? r.escalations : [];
  const out = [];
  const seen = new Set();
  for (const e of list) {
    if (!e || typeof e !== 'object' || e.deprecated === true) continue;
    const value = String(e.value == null ? '' : e.value).trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const dt = String(e.displayText == null ? '' : e.displayText).trim();
    out.push({ value, displayText: dt || value });
  }
  return out;
}

async function getEscalationOptions(fleetId, deps = {}) {
  const id = String(fleetId || '').trim();
  if (!id) { const e = new Error('getEscalationOptions: no fleetId'); e.code = 'NO_FLEET_ID'; throw e; }
  const get = deps.apiGet || apiGet;
  return _parseEscalationOptions(await get('/api/v1/maintenanceConfiguration?fleetIds=' + encodeURIComponent(id)));
}

function _hasEscalateFeature(userDetails) {
  const u = _jsonish(userDetails);
  if (!u || typeof u !== 'object') return false;
  const feats = Array.isArray(u.activeFeatures) ? u.activeFeatures
    : (u.user && Array.isArray(u.user.activeFeatures)) ? u.user.activeFeatures : [];
  return feats.includes(ESCALATE_FEATURE);
}

function _userAlias(userDetails) {
  const u = _jsonish(userDetails);
  if (!u || typeof u !== 'object') return '';
  const a = u.userName || u.alias || u.login;
  return typeof a === 'string' ? a.trim() : '';
}

function _normList(v) {
  let arr;
  if (Array.isArray(v)) arr = v;
  else if (typeof v === 'string') arr = v.split(/[;,]/);
  else return [];
  const out = [];
  for (const x of arr) {
    const s = String((x && typeof x === 'object') ? (x.value == null ? '' : x.value) : (x == null ? '' : x)).trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function _currentEscalations(serviceAgg) {
  const s = _jsonish(serviceAgg);
  if (!s || typeof s !== 'object') return [];
  return _normList(s.escalations || (s.workRequest && s.workRequest.escalations));
}

function _escalationInvalid(msg) {
  const e = new Error(msg);
  e.code = 'ESCALATION_INVALID';
  return e;
}

function _validateEscalationChange({ add, remove, comment } = {}) {
  const a = _normList(Array.isArray(add) ? add : []);
  const r = _normList(Array.isArray(remove) ? remove : []);
  const c = String(comment == null ? '' : comment).trim();
  if (!a.length && !r.length) throw _escalationInvalid('No escalation changes requested');
  const both = a.find((v) => r.includes(v));
  if (both) throw _escalationInvalid('Escalation ' + both + ' cannot be both added and removed');
  const carrier = r.includes(CARRIER_UPDATE_ESCALATION);
  if (carrier && (r.length > 1 || a.length > 0)) {
    throw _escalationInvalid(CARRIER_UPDATE_ESCALATION + ' must be de-escalated by itself');
  }
  if (!c && (a.length > 0 || carrier)) throw _escalationInvalid('A reason comment is required');
  if (c.length > ESCALATION_COMMENT_MAX) {
    throw _escalationInvalid('Comment exceeds ' + ESCALATION_COMMENT_MAX + ' characters');
  }
  return { add: a, remove: r, comment: c, carrier };
}

function _buildUpdateEscalationsBody({ workRequestId, aaid, add, remove, comment, createdBy, now } = {}) {
  const v = _validateEscalationChange({ add, remove, comment });
  const wr = String(workRequestId || '').trim();
  const id = String(aaid || '').trim();
  const by = String(createdBy || '').trim();
  if (!wr) throw _escalationInvalid('workRequestId is required');
  if (!id) throw _escalationInvalid('aaid is required');
  if (!by) throw _escalationInvalid('createdBy is required');
  // Deliberate user decision (2026-10-30): EVERY escalation comment (escalate
  // and de-escalate, including MCS_CARRIER_UPDATE_REQUEST removal) is
  // INTERNAL ONLY and never carrier-visible. AAP's own default flips carrier
  // removal to externalConsumers:['CARRIER']; we intentionally do not. Since
  // nothing is shared with the carrier, no carrier redaction is applied.
  return {
    workRequestId: wr,
    aaid: id,
    escalationsToAdd: v.add,
    escalationsToRemove: v.remove,
    reasonComment: {
      timestamp: (now || new Date()).toISOString(),
      text: v.comment,
      createdBy: by,
      internalOnly: true,
      externalConsumers: [],
    },
  };
}

async function updateEscalations(opts, deps = {}) {
  const body = _buildUpdateEscalationsBody(opts || {});
  const post = deps.apiPost || apiPost;
  const resp = await post(UPDATE_ESCALATIONS_PATH, body);
  // Never log the comment text — only WR id + values.
  logger.info('[escalation] WR ' + body.workRequestId + ' add=[' + body.escalationsToAdd.join(',') +
    '] remove=[' + body.escalationsToRemove.join(',') + ']');
  return { ok: true, response: _jsonish(resp), add: body.escalationsToAdd, remove: body.escalationsToRemove };
}

// High-level: upload a list of attachments to a just-created WR. Each attachment
// is { name, dataUrl } (dataUrl = "data:<mime>;base64,<...>" as produced by the
// WR modal's FileReader). Best-effort: failures are collected, not thrown, so a
// bad attachment never sinks a successfully-created WR.
//
// STRATEGY (2026-10-19): try the PROVEN server-side updateWorkRequest {images}
// path FIRST (one call, no S3 PUT). Only if that fails fall back to the
// presigned doc/uploadLink → S3 flow. This fixes attachments that were silently
// not completing (documentStatuses stuck at uploadComplete:false).
async function uploadWrAttachments(workRequestId, attachments, opts = {}) {
  const list = Array.isArray(attachments) ? attachments : [];

  // PRIMARY: updateWorkRequest { images:[dataUrl...] }.
  // opts.skipImagesPath: AAP's current updateWorkRequest rejects string images
  // with HTTP 500 ("Cannot construct instance of ...Image ... from String
  // value", seen live 2026-10-27), so callers can go straight to uploadLink.
  const dataUrls = list.map((a) => (a && (a.dataUrl || a))).filter((u) => typeof u === 'string' && u.startsWith('data:'));
  if (dataUrls.length && !opts.skipImagesPath) {
    try {
      const r = await updateWorkRequestImages(workRequestId, dataUrls);
      if (r && r.ok) {
        logger.info('[doc-upload] attached ' + dataUrls.length + ' image(s) to WR ' + workRequestId + ' via updateWorkRequest (server-side, no S3)');
        return list.map((a, i) => ({ name: (a && a.name) || ('attachment-' + (i + 1)), ok: true, via: 'updateWorkRequest' }));
      }
    } catch (e) {
      logger.warn('[doc-upload] updateWorkRequest images path failed (' + e.message + ') — falling back to presigned S3 flow');
    }
  }

  // FALLBACK: presigned doc/uploadLink → S3 PUT → associate.
  const out = [];
  let loggedShape = false;
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    // Accept BOTH shapes: a bare dataUrl STRING (what the WR modal actually
    // sends — _attachments.map(a => a.dataUrl)) OR a { name, dataUrl } object.
    // The old code only handled the object shape, so string dataURLs failed with
    // "not a base64 data URL" (confirmed live 2026-10-19 on WR f85a6136).
    const att = (typeof raw === 'string') ? { name: 'attachment-' + (i + 1), dataUrl: raw } : (raw || {});
    const name = att.name || ('attachment-' + (i + 1));
    try {
      // Parse the data URL → mime + raw bytes.
      const du = String(att.dataUrl || '');
      const m = du.match(/^data:([^;]+);base64,(.*)$/);
      if (!m) { out.push({ name, ok: false, error: 'not a base64 data URL' }); continue; }
      const mime = m[1];
      const buf = Buffer.from(m[2], 'base64');

      const link = await getDocumentUploadLink({
        serviceEntityId: workRequestId,
        serviceEntityIdCategory: opts.serviceEntityIdCategory,
        documentType: opts.documentType,
        vendor: opts.vendor || null,
        filename: name,
        mime,
        maintenanceType: opts.maintenanceType,
        workState: opts.workState,
      });
      if (!loggedShape) {
        loggedShape = true;
        logger.info('[doc-upload] first uploadLink response shape:\n' + JSON.stringify(link, null, 2));
      }
      const uploadLink = link && (link.uploadLink || link.url || link.preSignedUrl || link.presignedUrl);
      const documentId = link && (link.documentId || link.docId || link.id);
      if (!uploadLink) { out.push({ name, ok: false, error: 'no uploadLink in response' }); continue; }

      await uploadDocumentFile(uploadLink, buf, mime);

      // Associate only if the upload-link step didn't already bind to the WR.
      if (documentId) {
        try { await associateDocument({ documentId, serviceEntityId: workRequestId, serviceEntityIdCategory: opts.serviceEntityIdCategory }); }
        catch (e) { logger.warn('[doc-upload] associate failed for ' + name + ': ' + e.message); }
      }
      logger.info('[doc-upload] uploaded ' + name + ' → WR ' + workRequestId + (documentId ? ' (doc ' + documentId + ')' : ''));
      out.push({ name, ok: true, documentId: documentId || null });
    } catch (e) {
      logger.warn('[doc-upload] FAILED ' + name + ': ' + (e && e.message));
      out.push({ name, ok: false, error: (e && e.message) || String(e) });
    }
  }
  return out;
}

module.exports = {
  evaluateInPage,
  apiGet,
  apiPost,
  apiPut,
  createWorkOrder,
  _commitApprovedWorkOrder,     // write-gate send path only (token-checked)
  _parseAapErrorField,          // exported for self-healing unit tests
  _correctCreateRepairField,    // exported for self-healing unit tests
  _resolveVendorCode,           // exported: resolve vendor display name -> live AAP vendorId
  _vendorCode,                  // exported: naive fallback vendor code
  _setVendorListForTest,        // test seam: inject a vendor-config list
  _buildCreateRepairBody,       // exported: build the /createRepair body (yard/location mapping tests)
  vreRecommendMatrix,
  updateWorkRequestImages,      // server-side attachment path (images[] data URLs)
  getDocumentUploadLink,
  uploadDocumentFile,
  associateDocument,
  uploadWrAttachments,
  searchServices,
  _searchBody,                  // exported: search body = defaults + request + cleaned filters (tests)
  searchAssets,
  ASSET_FALLBACK_FLEET_IDS,     // exported: known-good asset-search fleetIds fallback (tests)
  DEFAULT_ASSET_FLEET_IDS,      // exported: settings.assetFleetIds default (original 8 + ATS NA Tractor)
  getFleet,
  buildTrackerRows,
  buildFleetDataset,
  resolveDomicileFilter,        // fleet-build domicile scope (settings.domiciles / defaults), uppercased
  refreshUnit,
  getService,
  getServiceIfWarm,             // fleet-autopilot: warm-only getService (never opens a page)
  isWarm,                       // fleet-autopilot: page + token present
  _setWarmForTest,              // test seam: set the warm page/token
  getServiceHistory,            // relay-extract §11.3: /serviceaggregates/{id}/history
  getServiceHistoryCached: _cachedServiceHistory, // per-unit callers only (8 s timeout, process cache)
  _resetHistoryCacheForTest,    // test seam: clear the process history cache
  getAsset,
  getServiceMoves,
  getMaintenanceSchedules,
  getDvirs,
  getAvmCodes,
  getUserDetails,
  getVendorConfigs,
  getAvmTree,
  avmTypeFor,
  searchAllPages,
  findOpenWO,
  buildLongDwellSources,
  getFleetGeofencesViaApi, // API-first live geofence + GPS (replaces geofence_scraper DOM scrape)
  getWorkOrderDetailViaApi, // API-first WO detail (replaces aap_wo_scraper DOM scrape)
  getLocationLatest,
  reverseGeocodeGps,            // GPS -> street address (AAP's own HERE lookup)
  _offSiteFromGeocode,          // exported for tests
  _locIso,                      // exported for tests (repair timeline location fix time)
  getEscalationOptions,         // live escalation teams for a fleet
  updateEscalations,            // POST /workRequest/updateEscalations
  _parseEscalationOptions,      // exported for tests
  _buildUpdateEscalationsBody,  // exported for tests
  _validateEscalationChange,    // exported for tests
  _currentEscalations,
  _hasEscalateFeature,
  _userAlias,
  ESCALATION_COMMENT_MAX,
  CARRIER_UPDATE_ESCALATION,
  dispose,
  _setProviderForTest,          // test seam: inject a fake browser_provider (inert unless called)
  _setAuthReporterForTest,      // test seam: inject a fake auth-report (inert unless called)
  getCallStats,                 // AAP call counters (timeouts, consecutiveTimeouts) for fleet freshness
  _resetCallStatsForTest,       // test seam: zero the call counters
};
