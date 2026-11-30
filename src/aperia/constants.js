'use strict';
/**
 * src/aperia/constants.js — Aperia HALO Connect (amazon.aperiatech.com) constants. Pure, no requires.
 *
 * Aperia network calls come from a user action (a sign-in, a click or the opt-in alert watcher) or the
 * gated background sign-in (src/aperia/auto-auth.js); nothing here schedules anything. The client is
 * READ-ONLY: GET only, never a write method.
 */
const HOST = 'amazon.aperiatech.com';
const BASE_URL = 'https://amazon.aperiatech.com';
const PORTAL_URL = BASE_URL + '/';
const API_PREFIX = '/api/v1/';
// Dedicated partition (task brief). Not the Split View vendor partition persist:vendor-aperia.
const PARTITION = 'persist:aperia';
const PAGE_SIZE = 500;

// ── REST (confirmed by read-only discovery, task brief "CONFIRMED API shapes") ──
const VEHICLES_PATH = '/api/v1/vehicles';
const ISSUES_BY_VEHICLE_PATH = '/api/v1/issues/by/vehicle';
const VEHICLE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Account list (id / name / vehiclesCount are the only fields kept; see parsers.parseAccountsPage).
const ACCOUNTS_PATH = '/api/v1/accounts';
// Vehicle-group list (LIVE PROBE #3: all lowercase; /vehicleGroups and /vehicle-groups are 404). Rows in
// `vehicleGroups`; only id / name / account.id / account.name / vehiclesCount are kept (parsers). Never
// /vehiclegroups/{id}/... (reports, import).
const VEHICLE_GROUPS_PATH = '/api/v1/vehiclegroups';
// Server-side scope filters. LIVE PROBE (aperia-scope-probe/probe2.js): only the SINGULAR params narrow
// the result (accountId=25102 -> 78 vehicles / 60 issues; vehicleGroupId=653 -> 43 / 34). The plurals and
// name variants (accountIds, accounts, account, accountName(s), vehicleGroupIds, groupId(s), vehicleGroups,
// vehicleGroupName(s)) are silently ignored and return the full list, so they are never built or allowed.
const SCOPE_PARAMS = Object.freeze(['accountId', 'vehicleGroupId']);
const SCOPE_ID_RE = /^\d{1,12}$/;
// Per-unit search on /api/v1/vehicles for fleet units the scoped searches did not cover (account-scope.js).
// UNVERIFIED live: the app uses the first candidate that verifies (filter applied + every row's
// fleetVehicleId equals the unit). Default try order; the user can override it without a code edit with
// "unitParams" in aperia_scope_pref.json (scope-pref.unitParams()), limited to these names.
const UNIT_SEARCH_PARAMS = Object.freeze(['fleetVehicleId', 'fleetVehicleIds', 'search']);
const UNIT_VALUE_RE = /^[A-Za-z0-9._-]{1,40}$/;
// Per-unit searches read page 0 only at this size: an ignored param returns the whole fleet, and an exact
// unit match has at most a few rows.
const UNIT_PAGE_SIZE = 10;

function _page(n) { const p = Number(n); return Number.isInteger(p) && p >= 0 ? p : 0; }

/**
 * _scopeQs(scope) -> '' (no scope) | '&accountId=<digits>' | '&vehicleGroupId=<digits>' | null (invalid:
 * not exactly one of the two keys, or a non-digit id).
 */
function _scopeQs(scope) {
  if (scope === undefined || scope === null) return '';
  if (typeof scope !== 'object') return null;
  const keys = SCOPE_PARAMS.filter((k) => scope[k] !== undefined && scope[k] !== null);
  if (keys.length !== 1) return null;
  const v = String(scope[keys[0]]).trim();
  return SCOPE_ID_RE.test(v) ? '&' + keys[0] + '=' + v : null;
}

/**
 * vehiclesPath(page, scope?) -> '/api/v1/vehicles?page=N&size=500' (rows in `vehicles`), plus the singular
 * '&accountId=<id>' or '&vehicleGroupId=<id>' when `scope` is given; null for an invalid scope.
 */
function vehiclesPath(page, scope) {
  const q = _scopeQs(scope);
  return q === null ? null : VEHICLES_PATH + '?page=' + _page(page) + '&size=' + PAGE_SIZE + q;
}

/**
 * vehiclesUnitPath(page, param, unit) -> '/api/v1/vehicles?page=N&size=10&<param>=<unit>' | null when the
 * param is not a UNIT_SEARCH_PARAMS name or the unit is not a plain unit id.
 */
function vehiclesUnitPath(page, param, unit) {
  const u = String(unit == null ? '' : unit).trim();
  if (!UNIT_SEARCH_PARAMS.includes(param) || !UNIT_VALUE_RE.test(u)) return null;
  return VEHICLES_PATH + '?page=' + _page(page) + '&size=' + UNIT_PAGE_SIZE + '&' + param + '=' + encodeURIComponent(u);
}

/** accountsPath(page) -> '/api/v1/accounts?page=N&size=500' (rows in `accounts`). */
function accountsPath(page) { return ACCOUNTS_PATH + '?page=' + _page(page) + '&size=' + PAGE_SIZE; }

/** vehicleGroupsPath(page) -> '/api/v1/vehiclegroups?page=N&size=500' (rows in `vehicleGroups`). */
function vehicleGroupsPath(page) { return VEHICLE_GROUPS_PATH + '?page=' + _page(page) + '&size=' + PAGE_SIZE; }

/** vehiclePath(id) -> '/api/v1/vehicles/{id}' | null when the id is not a plain id. */
function vehiclePath(id) {
  const s = String(id == null ? '' : id).trim();
  return VEHICLE_ID_RE.test(s) ? VEHICLES_PATH + '/' + encodeURIComponent(s) : null;
}

/**
 * issuesByVehiclePath(page, scope?) -> the active-issues feed URL from the brief (rows in `content`), plus
 * the singular scope param as in vehiclesPath; null for an invalid scope.
 */
function issuesByVehiclePath(page, scope) {
  const q = _scopeQs(scope);
  if (q === null) return null;
  return ISSUES_BY_VEHICLE_PATH + '?page=' + _page(page) + '&size=' + PAGE_SIZE
    + '&withActiveIssuesOnly=true&showOnlyMyVehicles=FALSE'
    + '&sort=issueSummary.maxSeverity,desc&sort=issueSummary.maxDateDetected,desc' + q;
}

// ── WebSocket (alert push) ──
// LIVE DISCOVERY 2026-11-22 (src/dev/dev-aperia-probe.js run + the portal bundle assets/index-HrKNpJjF.js):
//  - Socket: wss://amazon.aperiatech.com/api/ws/events?x-authorization=<JWT>, handshake 101. The JWT is
//    the portal's own `auth_token` (localStorage), set from the Authorization response header of the
//    portal's sign-in (POST /api/v1/login, OTP validate, or SSO /auth-code/exchange). Claims: sub,
//    sessionId, isMfaEnabled, scope=WEB, iat, nbf, exp; lifetime 720h. It must never be logged or stored.
//  - Token mint: NONE. There is no WS-token mint endpoint. /api/v1/notifications/{id} is the alert-SETTINGS
//    resource (GET by id, PUT update), so GET /api/v1/notifications/token is a GET-by-id with a bad id
//    (400 VALIDATION_FAILED). Never call it. The token is captured passively from the portal's own socket
//    URL (CDP Network.webSocketCreated) in the sign-in window.
//  - Client keepalive: send the text `__ping__` every 30 s; the server answers `__pong__`. The portal stops
//    reconnecting after 10 unclean closes.
//  - Message: a JSON text frame `{ type, data }`. Alert types: NEW_ISSUE, SEVERITY_CHANGE (the portal
//    ignores ISSUE_CSV_GENERATED). data fields the portal reads: id (issue id), severity
//    (CRITICAL|MAJOR|MINOR), type (issue state, e.g. UNDERINFLATION), vehicle.id, vehicle.fleetVehicleId.
//    positionName and account.name are NOT read from the frame: get them from GET /api/v1/vehicles/{id}
//    (sensors[].issue.id -> positionName, account.name). No alert frame arrived during the 3-minute watch,
//    so this format comes from the portal's consumer code, not an observed frame.
const WS_URL = 'wss://amazon.aperiatech.com/api/ws/events';
const WS_PATH = '/api/ws/events';
const WS_TOKEN_PARAM = 'x-authorization';
const WS_MINT_PATH = null; // UNDETERMINED by design: no mint exists (see above). Not /api/v1/notifications/token.
const WS_MINT_CONFIRMED = false;
const WS_TOKEN_SOURCE = 'portal-socket-url'; // passive capture only; never minted by this app
const WS_PING = '__ping__';
const WS_PONG = '__pong__';
const WS_PING_MS = 30e3;
const WS_MAX_RECONNECTS = 10;
const WS_EVENT_TYPES = Object.freeze({ NEW_ISSUE: 'NEW_ISSUE', SEVERITY_CHANGE: 'SEVERITY_CHANGE', ISSUE_CSV_GENERATED: 'ISSUE_CSV_GENERATED' });
const WS_ALERT_TYPES = Object.freeze(['NEW_ISSUE', 'SEVERITY_CHANGE']);
// WS-first watcher allowed: the token is captured passively (no mint) and the frame format is known.
// The issues poll runs on every watcher tick, socket open or not (the frame format is unverified live).
const APERIA_WS_ENABLED = true;

// ── Forbidden ──
// Never called: /tires and /sensors (405), /pressures and /telemetry (404).
const FORBIDDEN_PATH_RES = Object.freeze([
  /^\/api\/v1\/vehicles\/[^/]+\/tires(\/|$)/i,
  /^\/api\/v1\/vehicles\/[^/]+\/sensors(\/|$)/i,
  /^\/api\/v1\/vehicles\/[^/]+\/pressures(\/|$)/i,
  /^\/api\/v1\/vehicles\/[^/]+\/telemetry(\/|$)/i,
]);
const FORBIDDEN_ENDPOINTS = Object.freeze([
  '/api/v1/vehicles/{id}/tires', '/api/v1/vehicles/{id}/sensors', '/api/v1/vehicles/{id}/pressures', '/api/v1/vehicles/{id}/telemetry',
]);
const WRITE_METHODS = Object.freeze(['POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_METHODS = Object.freeze(['GET']);

// ── Timing ──
const SIGNIN_WINDOW_MS = 10 * 60e3;
const FETCH_TIMEOUT_MS = 30e3;
const MAX_BODY_BYTES = 40 * 1024 * 1024;

// ── Client core ──
const CONCURRENCY = 6;
const INDEX_TTL_MS = 6 * 3600e3;
const INDEX_MISS_REBUILD_MS = 15 * 60e3;
const REAUTH_WAIT_MS = 120e3;
// Background sign-in (Phase E, src/aperia/auto-auth.js + session.backgroundLogin): a hidden window on the
// portal with the stored-credential auto-login. Same rate limits as DTNA (src/utils/auth-retry-gate.js).
const BG_LOGIN_WAIT_MS = 60e3;
const BG_STARTUP_DELAY_MS = 25e3;
const BG_MIN_GAP_MS = 2 * 60e3;
const BG_FAIL_COOLDOWN_MS = 5 * 60e3;
const BG_ACTION_COOLDOWN_MS = 30 * 60e3;
// After the Bearer is captured the hidden window stays up to this long for the portal's own alert
// socket, so its x-authorization token is captured too (the opt-in watcher's WS path).
const BG_WS_GRACE_MS = 10e3;
const MAX_PAGES = 100;
const BULK_MAX = 500;
const UNIT_MAX = 40;

// ── Tire / GPS rules ──
const STALE_MS = 7 * 24 * 3600e3;
const CRITICAL_RATIO = 0.8;
const LOW_RATIO = 0.9;
const HIGH_RATIO = 1.1;
const PLACEHOLDER_GPS = Object.freeze({ lat: -11.11111, lng: 11.11111 });
const GPS_EPS = 1e-4;
const US_BOX = Object.freeze({ latMin: 24, latMax: 50, lngMin: -125, lngMax: -66 });

// ── Alert watcher ──
const ALERT_POLL_DEFAULT_MIN = 5;
const ALERT_POLL_MIN = 1;
const ALERT_POLL_MAX = 60;
const SEEN_FILE = 'aperia_seen_alerts.json';
const SEEN_MAX_AGE_MS = 60 * 24 * 3600e3;
const SEEN_MAX = 50000;
const TZ = 'America/New_York';
const WS_OPEN_TIMEOUT_MS = 15e3;

// Query keys allowed per list path. accountId / vehicleGroupId: digits, at most once, never together.
// /vehicles also takes ONE per-unit search key (UNIT_SEARCH_PARAMS), never with a scope param.
const QUERY_KEYS = Object.freeze({
  [VEHICLES_PATH]: Object.freeze(['page', 'size', 'accountId', 'vehicleGroupId'].concat(UNIT_SEARCH_PARAMS)),
  [ISSUES_BY_VEHICLE_PATH]: Object.freeze(['page', 'size', 'withActiveIssuesOnly', 'showOnlyMyVehicles', 'sort', 'accountId', 'vehicleGroupId']),
  [ACCOUNTS_PATH]: Object.freeze(['page', 'size']),
  [VEHICLE_GROUPS_PATH]: Object.freeze(['page', 'size', 'search']),
});
const DIGIT_KEYS = Object.freeze(['page', 'size', 'accountId', 'vehicleGroupId']);

function _queryOk(allowed, qs) {
  if (!qs) return true;
  const seen = new Set();
  for (const part of qs.split('&')) {
    const i = part.indexOf('=');
    const k = i < 0 ? part : part.slice(0, i);
    const v = i < 0 ? '' : part.slice(i + 1);
    if (!allowed.includes(k)) return false;
    if (DIGIT_KEYS.includes(k) && !/^\d{1,12}$/.test(v)) return false;
    if (k === 'search' && !/^[A-Za-z0-9%._-]{1,80}$/.test(v)) return false;
    if (UNIT_SEARCH_PARAMS.includes(k) && !/^[A-Za-z0-9%._-]{1,80}$/.test(v)) return false;
    if ((SCOPE_PARAMS.includes(k) || UNIT_SEARCH_PARAMS.includes(k)) && seen.has(k)) return false;
    seen.add(k);
  }
  if (seen.has('accountId') && seen.has('vehicleGroupId')) return false;
  const unitKeys = UNIT_SEARCH_PARAMS.filter((k) => seen.has(k)).length;
  return allowed === QUERY_KEYS[VEHICLES_PATH] && unitKeys
    ? unitKeys === 1 && !SCOPE_PARAMS.some((k) => seen.has(k))
    : true;
}

/**
 * isAllowedApiPath(path) -> true only for GET-able /api/v1/vehicles, /api/v1/vehicles/{id} (no query),
 * /api/v1/issues/by/vehicle, /api/v1/accounts and /api/v1/vehiclegroups (the lists only; /accounts/{id}
 * and /vehiclegroups/{id}/... are rejected). A query
 * string, when present, must use only that path's QUERY_KEYS. /vehicles takes at most one per-unit search
 * key (UNIT_SEARCH_PARAMS, plain unit value) and never together with accountId / vehicleGroupId.
 */
function isAllowedApiPath(path) {
  const s = String(path || '');
  const qi = s.indexOf('?');
  const p = qi < 0 ? s : s.slice(0, qi);
  const qs = qi < 0 ? '' : s.slice(qi + 1);
  if (Object.prototype.hasOwnProperty.call(QUERY_KEYS, p)) return _queryOk(QUERY_KEYS[p], qs);
  return qi < 0 && /^\/api\/v1\/vehicles\/[A-Za-z0-9_-]{1,64}$/.test(p);
}

/** parseUrl(s) -> URL | null. */
function parseUrl(s) { try { return new URL(String(s || '')); } catch (_) { return null; } }

/** isApiUrl(url) -> true for https://amazon.aperiatech.com/api/v1/* only. */
function isApiUrl(url) {
  const u = parseUrl(url);
  return !!u && u.protocol === 'https:' && u.hostname === HOST && u.pathname.startsWith(API_PREFIX);
}

/** isForbiddenPath(pathname) -> true for the never-call endpoints. */
function isForbiddenPath(pathname) {
  const p = String(pathname || '').split('?')[0];
  return FORBIDDEN_PATH_RES.some((re) => re.test(p));
}

/** isPortalUrl(url) -> https on the Aperia host (navigation allow-list for the sign-in window). */
function isPortalUrl(url) {
  const u = parseUrl(url);
  return !!u && u.protocol === 'https:' && u.hostname === HOST;
}

module.exports = {
  HOST, BASE_URL, PORTAL_URL, API_PREFIX, PARTITION, PAGE_SIZE,
  VEHICLES_PATH, ISSUES_BY_VEHICLE_PATH, VEHICLE_ID_RE, vehiclesPath, vehiclePath, issuesByVehiclePath,
  ACCOUNTS_PATH, accountsPath, VEHICLE_GROUPS_PATH, vehicleGroupsPath, SCOPE_PARAMS,
  UNIT_SEARCH_PARAMS, UNIT_PAGE_SIZE, vehiclesUnitPath,
  WS_URL, WS_PATH, WS_TOKEN_PARAM, WS_MINT_PATH, WS_MINT_CONFIRMED, WS_TOKEN_SOURCE,
  WS_PING, WS_PONG, WS_PING_MS, WS_MAX_RECONNECTS, WS_EVENT_TYPES, WS_ALERT_TYPES, APERIA_WS_ENABLED,
  FORBIDDEN_PATH_RES, FORBIDDEN_ENDPOINTS, WRITE_METHODS, ALLOWED_METHODS,
  SIGNIN_WINDOW_MS, FETCH_TIMEOUT_MS, MAX_BODY_BYTES,
  CONCURRENCY, INDEX_TTL_MS, INDEX_MISS_REBUILD_MS, REAUTH_WAIT_MS, MAX_PAGES, BULK_MAX, UNIT_MAX,
  BG_LOGIN_WAIT_MS, BG_STARTUP_DELAY_MS, BG_MIN_GAP_MS, BG_FAIL_COOLDOWN_MS, BG_ACTION_COOLDOWN_MS, BG_WS_GRACE_MS,
  STALE_MS, CRITICAL_RATIO, LOW_RATIO, HIGH_RATIO, PLACEHOLDER_GPS, GPS_EPS, US_BOX,
  ALERT_POLL_DEFAULT_MIN, ALERT_POLL_MIN, ALERT_POLL_MAX, SEEN_FILE, SEEN_MAX_AGE_MS, SEEN_MAX, TZ, WS_OPEN_TIMEOUT_MS,
  parseUrl, isApiUrl, isForbiddenPath, isPortalUrl, isAllowedApiPath,
};
