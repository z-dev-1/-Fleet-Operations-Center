'use strict';
/**
 * ipc/credentials.js - Site credential manager IPC handlers
 * S23-0 (2026-06-28): VENDOR_CRED_KEYS, _HOST_TO_VENDOR, getForHostname()
 * BUG FIX: loadCredentials was never exported; auto-login.js was broken.
 *
 * FEATURE (2026-07-22): credentials:test-login -- lets Setup/Settings open
 * a REAL vendor portal window and attempt the exact same auto-login pass
 * (src/orcha/auto-login.js) the background AAP/Relay scraper already
 * relies on in production for these hosts -- so "Test login" here is
 * proof the SAME credentials that power live scraping actually work, not
 * a separate, disconnected check.
 *
 * Deliberately its own small, fixed allowlist (VENDOR_TEST_URLS below)
 * rather than reusing/widening ipc/orcha.js's open-popup
 * POPUP_ALLOWED_HOSTS -- that allowlist is scoped tight on purpose
 * (Issue #4 hardening, internal-Amazon hosts only) and vendor portals are
 * a deliberately separate trust boundary from it. This handler only ever
 * opens one of the fixed hostnames already trusted by auto-login.js's own
 * VENDOR_PARTITIONS/LOGIN_STRATEGIES maps -- never an arbitrary URL.
 */

const { BrowserWindow }          = require('electron');
const creds  = require("../security/credentials");
const logger = require("../utils/logger")("ipc:credentials");
const { handle, requireString } = require('./_safe');
const { ConfigError }           = require("../utils/errors");

const KEY_RE = /^[A-Za-z0-9._:@-]{1,128}$/;

function _validateKey(key) {
  requireString(key, "key");
  if (!KEY_RE.test(key)) throw new ConfigError("invalid key chars","key");
}

// Main-process-only keys: renderer IPC may not write or delete them
// (the Quick template is written only by src/quick/transport.js).
const RESERVED_KEYS = new Set(['quickChatTemplate']);
function _rejectReserved(key) {
  if (RESERVED_KEYS.has(key)) throw new ConfigError('reserved key', 'key');
}

const VENDOR_CRED_KEYS = {
  paccar:    { user: "vendor.paccar.username",    pass: "vendor.paccar.password"    },
  volvo:     { user: "vendor.volvo.username",     pass: "vendor.volvo.password"     },
  record360: { user: "vendor.record360.username", pass: "vendor.record360.password" },
  aperia:    { user: "vendor.aperia.username",    pass: "vendor.aperia.password"    },
  reach24:   { user: "vendor.reach24.username",   pass: "vendor.reach24.password"   },
  dtna:      { user: "vendor.dtna.username",      pass: "vendor.dtna.password"      },
  roadready: { user: "vendor.roadready.username", pass: "vendor.roadready.password" },
  velogic:   { user: "vendor.velogic.username",   pass: "vendor.velogic.password"   },
  abs:       { user: "vendor.abs.username",       pass: "vendor.abs.password"       },
};

const _HOST_TO_VENDOR = {
  "paccarpg.decisiv.net":           "paccar",
  "volvopg.asist.decisiv.net":      "volvo",
  "dashboard.record360.com":        "record360",
  "amazon.aperiatech.com":          "aperia",
  "amazon.reach24.net":             "reach24",
  "dtna.my.site.com":               "dtna",
  "ciam.dtna.com":                  "dtna",
  "login.dtna.com":                 "dtna",
  // FEATURE (2026-07-23): real login-form hostname after DTNA/Daimler
  // Truck's migration to daimlertruck.com (Azure B2C) -- see matching
  // comment in src/orcha/auto-login.js VENDOR_PARTITIONS.
  "login.na.ciam.daimlertruck.com": "dtna",
  "login.ciam.daimlertruck.com":    "dtna",
  "roadready.fadv.com":             "roadready",
  "velogic.my.site.com":            "velogic",
  "www.access-billing-services.com":"abs",
};

// FEATURE (2026-07-22): fixed set of vendor portal "landing page" URLs
// that credentials:test-login is allowed to open -- root/entry-point URL
// for each, not a user-specific bookmark (e.g. a saved estimate ID),
// since this is meant to work for ANY user on a fresh install, not just
// whoever's Accounts list happens to already have a stale deep link.
// 'uptake' is intentionally separate from VENDOR_CRED_KEYS/_HOST_TO_VENDOR
// above -- fleet.uptake.com uses Amazon Midway SSO (LOGIN_STRATEGIES:
// 'sso-click' in auto-login.js), not a stored username/password, so it
// has no credential keys and needs none.
const VENDOR_TEST_URLS = {
  paccar:    'https://paccarpg.decisiv.net/',
  volvo:     'https://volvopg.asist.decisiv.net/',
  record360: 'https://dashboard.record360.com/',
  aperia:    'https://amazon.aperiatech.com/',
  reach24:   'https://amazon.reach24.net/',
  // FIX (2026-10): use the DTNA Service Tracker APP root, not a hardcoded
  // Azure B2C authorize URL. The old static authorize URL embedded a one-time
  // `nonce` + `state` (B2C anti-replay tokens from 2026-07); those expired, so
  // every login POSTed to /oauth2/authresp and got "Bad Request" (confirmed
  // live via the azure-b2c post-submit diagnostic). Mirroring the user's manual
  // flow: open the app/case URL -> DTNA detects no session -> redirects to the
  // Daimler login with FRESH tokens it mints itself -> after login it auto-
  // refreshes to the destination. Live logs confirm this app URL redirects
  // through login.na.ciam.daimlertruck.com (azure-b2c) and reaches target.
  dtna:      'https://dtna.my.site.com/Servicetracker/',
  // FEATURE (2026-07-23): RoadReady's real entry point is this Amazon
  // Freight Partner Salesforce case-list URL, confirmed live by the user
  // -- not roadready.fadv.com. Lands on a page with an 'Amazon SSO'
  // button (see auto-login.js sso-click handling for
  // amazonfreightpartner.my.salesforce.com), no stored credentials
  // needed, same as Uptake.
  roadready: 'https://amazonfreightpartner.my.salesforce.com/?ec=302&startURL=%2Fvisualforce%2Fsession%3Furl%3Dhttps%253A%252F%252Famazonfreightpartner.lightning.force.com%252Flightning%252Fo%252FCase%252Flist%253FfilterName%253DAll_AFP_Maintenance_Cases',
  velogic:   'https://velogic.my.site.com/',
  abs:       'https://www.access-billing-services.com/',
  uptake:    'https://fleet.uptake.com/?realm=amzlmiddlemile',
};

async function getForHostname(hostname) {
  const vendor = _HOST_TO_VENDOR[hostname];
  if (vendor && VENDOR_CRED_KEYS[vendor]) {
    const keys = VENDOR_CRED_KEYS[vendor];
    const user = await creds.get(keys.user);
    const pass = await creds.get(keys.pass);
    if (user && pass) { logger.info("getForHostname: hit:", vendor); return { username: user, password: pass, label: vendor }; }
    logger.warn("getForHostname: no creds for:", vendor, "-- save via Settings > Credentials");
    return null;
  }
  const all = creds.list();
  for (const key of all) {
    const raw = await creds.get(key); if (!raw) continue;
    try {
      const entry = JSON.parse(raw);
      if (entry.url && entry.username && entry.password) {
        try { if (new URL(entry.url).hostname === hostname) return { username: entry.username, password: entry.password, label: entry.label || key }; } catch (_) {}
      }
    } catch (_) {}
  }
  logger.warn("getForHostname: no match for:", hostname); return null;
}

function registerCredentialIPC() {
  handle("credentials:list", async () => creds.list());
  handle("credentials:has", async (_e, key) => { const all = await creds.list(); return all.includes(key); });
  handle("credentials:set", async (_e, key, val) => { _validateKey(key); _rejectReserved(key); await creds.set(key, typeof val==="string"?val:JSON.stringify(val)); logger.info("set:",key); return {ok:true}; });
  handle("credentials:get", async (_e, key) => { requireString(key,"key"); const v=await creds.get(key); return v===null?null:{ exists: true, key }; });
  handle("credentials:save", async (_e, e) => { if (!e||typeof e!=="object") throw new ConfigError("entry must be object","entry"); _validateKey(e.key); _rejectReserved(e.key); await creds.set(e.key, typeof e.value==="string"?e.value:JSON.stringify(e.value)); logger.info("saved:",e.key); return {ok:true,key:e.key}; });
  handle("credentials:delete", async (_e, key) => { requireString(key,"key"); _rejectReserved(key); await creds.delete(key); logger.info("deleted:",key); return {ok:true}; });
  handle("credentials:get-for-url", async (_e, url) => { requireString(url,"url"); try { const h=new URL(url).hostname; const f=await getForHostname(h); return f?{exists:true,hostname:h,label:f.label}:null; } catch(_){return null;} });

  // FEATURE (2026-07-22): opens a real, visible vendor portal window and
  // attempts one real auto-login pass -- see the module docblock above
  // for why this is a separate, fixed allowlist from open-popup's.
  // Returns as soon as the FIRST attempt completes (filled+submitted, or
  // determined not possible) and leaves the window open so the user can
  // see the actual result with their own eyes (dashboard vs. error page)
  // rather than this handler guessing at success from the URL alone --
  // deliberately not over-claiming a "verified successful login" this
  // handler can't fully confirm without knowing every vendor's specific
  // post-login page shape.
  // Silent vendor pre-warm (hidden window) — used by the inline split-view so a
  // DTNA offsite pane is logged in BEFORE/while it loads. Shares the vendor
  // partition, so warming the hidden window authenticates the webview too.
  handle("credentials:warm-vendor", async (_e, vendorId, targetUrl) => {
    requireString(vendorId, "vendorId");
    logger.info('credentials:warm-vendor for', vendorId, targetUrl ? ('@ ' + String(targetUrl).slice(0, 80)) : '(generic)');
    try {
      const { warmVendorSession } = require('../../src/scrapers/vendor_session');
      // Pass the exact URL (e.g. the DTNA case the user is opening) so the warm
      // hits the SAME page that needs auth — not a generic landing that may not.
      return await warmVendorSession(vendorId, targetUrl ? { targetUrl: String(targetUrl) } : {});
    } catch (e) {
      logger.warn('credentials:warm-vendor failed for', vendorId, ':', e.message);
      return { ok: false, loggedIn: false, error: e.message };
    }
  });

  handle("credentials:test-login", async (_e, vendorId) => {
    requireString(vendorId, "vendorId");
    const url = VENDOR_TEST_URLS[vendorId];
    if (!url) throw new ConfigError("unknown vendor for test-login: " + vendorId, "vendorId");
    const { attemptAutoLogin, isLoginPage, VENDOR_PARTITIONS, LOGIN_STRATEGIES } = require('../orcha/auto-login');
    const hostname = new URL(url).hostname;
    const win = new BrowserWindow({
      width: 1200, height: 800, show: true,
      title: 'Sign in \u2014 ' + vendorId,
      icon: require('../config/app-icon').getAppIconPath(),
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: VENDOR_PARTITIONS[hostname] || undefined,
      },
    });
    // FIX (2026-07-23): sso-click vendors (RoadReady, Uptake) route through
    // Amazon Midway. Their VENDOR_PARTITIONS entry is a brand-new, isolated
    // persist: session that has never itself completed mwinit/WebAuthn --
    // confirmed live: RoadReady's SSO click correctly reached
    // midway-auth.amazon.com, but landed on "AEA extension not installed"
    // (an Amazon Enterprise Access device/browser posture-check page), a
    // dead end with no login form, because that partition is cold. This
    // app already holds a fully valid Midway session (the one that lets
    // the main window load AAP -- see AuthManager/injectCookies in
    // scrapers/auth.js). Seed the vendor's own partition with the SAME
    // cookies before it ever loads, so it's already authenticated instead
    // of hitting that posture-check gate cold.
    if (LOGIN_STRATEGIES[hostname] === 'sso-click') {
      try {
        const { injectCookies } = require('../scrapers/auth');
        await require('../auth/session-seeder').seedOrLegacy(win.webContents.session, { reason: 'credentials:test-login', partition: VENDOR_PARTITIONS[hostname] || null }, () => injectCookies(win.webContents.session));
      } catch (e) {
        logger.warn('test-login: could not seed Midway cookies for', vendorId, ':', e.message);
      }
    }
    win.loadURL(url);
    // BUG FIX (2026-07-23): this used to attempt login exactly once, on the
    // very first did-finish-load. That works fine for a single-hop site,
    // but breaks for a vendor like DTNA whose landing page
    // (dtna.my.site.com) shows its OWN native Salesforce-style login form
    // (with real #username/#password fields that happily get filled and
    // submitted) before redirecting on to a completely different SSO
    // hostname (login.na.ciam.daimlertruck.com, an Azure B2C page) for the
    // credentials that actually matter. By the time that real page loaded,
    // this handler had already resolved and stopped listening, so the user
    // always ended up stuck on the SSO page unauthenticated -- looking like
    // "auto-login doesn't work" even though the fill+submit on the first
    // hop succeeded (confirmed in auto-login.log).
    // Now debounced across the WHOLE redirect chain, same as the live
    // scraper's attachAutoLogin(): every navigation resets a short settle
    // timer; once things stop moving we check once more for a login page
    // and try again (up to maxAttempts) instead of giving up after hop 1.
    return await new Promise((resolve) => {
      let resolved = false;
      let attempts = 0;
      let lastSite = hostname;
      const maxAttempts = 3;
      let settleTimer = null;
      // FIX (2026-07-23): sso-click strategy just calls .click() on a DOM
      // element -- the resulting navigation away is async and NOT
      // guaranteed to have started by the time the very next
      // did-navigate/did-finish-load fires (Salesforce Lightning in
      // particular fires spurious same-page nav events on internal
      // pushState transitions). Confirmed live: RoadReady's checkSettled
      // was resolving "done" while STILL on the exact same AFP url it had
      // just clicked "Amazon SSO" on, before ever reaching Midway or
      // roadready.fadv.com -- so the credential fill there never ran and
      // the user was left to sign in manually. Track the exact URL a fill
      // was attempted on; if we're still on that same URL, don't trust
      // "no login form present" as a real finish -- give it a few more
      // grace checks so a genuinely stuck/interstitial page still ends
      // via the hard timeout instead of hanging forever.
      let urlAtLastAttempt = null;
      let graceChecks = 0;
      const maxGraceChecks = 5;
      const hardTimeout = setTimeout(() => finish({ ok: true, attempted: attempts > 0, site: lastSite, timedOut: true }), 25000);

      const finish = (result) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(hardTimeout);
        clearTimeout(settleTimer);
        // FIX (2026-07-23): if the user closes the test-login popup
        // manually before auto-login settles, win.webContents is already
        // destroyed by the time this 'closed' listener runs --
        // removeListener on a destroyed webContents throws "Object has
        // been destroyed", surfacing as an uncaught exception (confirmed
        // live in errors.log). Harmless either way since the window (and
        // its listeners) are already gone; just don't let it throw.
        try {
          win.webContents.removeListener('did-finish-load', onNav);
          win.webContents.removeListener('did-navigate', onNav);
        } catch (_e) { /* window already destroyed -- nothing to clean up */ }
        resolve(result);
      };

      async function checkSettled() {
        if (resolved || win.isDestroyed()) return;
        const currentUrl = win.webContents.getURL();
        const onLoginPg = await isLoginPage(win.webContents);
        if (!onLoginPg) {
          if (urlAtLastAttempt && currentUrl === urlAtLastAttempt && graceChecks < maxGraceChecks) {
            // Still on the exact page we just clicked/filled on -- the real
            // navigation away likely hasn't started yet. Don't finish;
            // check again shortly (bounded by maxGraceChecks, with the
            // 25s hardTimeout above as the final backstop).
            graceChecks++;
            settleTimer = setTimeout(checkSettled, 1200);
            return;
          }
          // Settled somewhere that isn't a login form -- either the real
          // target (success) or a page auto-login has no strategy for.
          logger.info('test-login:', vendorId, 'settled, no login form present at', currentUrl.slice(0, 80));
          finish({ ok: true, attempted: attempts > 0, site: lastSite });
          return;
        }
        if (attempts >= maxAttempts) {
          logger.warn('test-login: max attempts reached, still on a login page:', vendorId, currentUrl.slice(0, 80));
          finish({ ok: true, attempted: attempts > 0, site: lastSite, maxAttemptsReached: true });
          return;
        }
        attempts++;
        try {
          const result = await attemptAutoLogin(win.webContents, currentUrl);
          lastSite = result.site || lastSite;
          logger.info('test-login:', vendorId, 'attempt', attempts, '-> filled:', result.filled, 'on', currentUrl.slice(0, 80));
          if (!result.filled) { finish({ ok: true, attempted: false, site: lastSite }); return; }
          urlAtLastAttempt = currentUrl;
          graceChecks = 0;
        } catch (e) {
          logger.warn('test-login error:', vendorId, e.message);
          finish({ ok: false, error: e.message });
          return;
        }
        // Filled + submitted -- wait for the resulting navigation, onNav
        // below will call checkSettled() again once things quiet down.
      }

      function onNav() {
        if (resolved) return;
        clearTimeout(settleTimer);
        settleTimer = setTimeout(checkSettled, 1200);
      }

      win.webContents.on('did-finish-load', onNav);
      win.webContents.on('did-navigate', onNav);
      win.on('closed', () => finish({ ok: true, attempted: attempts > 0, site: lastSite, closedByUser: true }));
    });
  });
  logger.info("Credentials IPC handlers registered");
}

module.exports = { registerCredentialIPC, getForHostname, VENDOR_CRED_KEYS, VENDOR_TEST_URLS, RESERVED_KEYS, _rejectReserved };
