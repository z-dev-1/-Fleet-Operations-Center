'use strict';
/**
 * src/slack/profile-enrichment.js — Digital FAS Phase 5: Slack profile
 * enrichment with a FRESHNESS policy (spec #8/#9).
 *
 * Separates IDENTITY ENRICHMENT from AUTHORIZATION (spec #9):
 *   - Authorization is resolved EVERY message (sender-profiles.resolveSender,
 *     from the Contact Book — unchanged, cheap, local).
 *   - Slack profile enrichment does NOT hit Slack every message. It runs only
 *     on FIRST CONTACT, when the stored profile is STALE (TTL), or on a FORCE
 *     refresh (operator request, or a high-risk action needs stronger identity
 *     confidence). Blank fields on a fresh profile do not force a re-fetch.
 *
 * This module decides WHETHER to enrich and performs the fetch; it does NOT
 * classify (identity-resolver) or assign permissions (permission-policy). The
 * actual Contact Book write is orchestrated by contact-sync.
 */

let store; try { store = require('../store'); } catch (_) { store = null; }
let logger; try { logger = require('../utils/logger').createLogger('profile-enrich'); } catch (_) { logger = { info() {}, warn() {} }; }

// Default TTL for a cached Slack profile (spec #9: ~24h).
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

// Identity-critical fields, reported when missing on a fresh profile. They no
// longer force a re-fetch inside the TTL: a fresh profile already holds what
// Slack returns, so fetching again cannot fill them. `org` is not listed
// because slack_send.fetchUserProfile never returns an org, so it can never be
// filled by a fetch.
const CRITICAL_FIELDS = ['email', 'title'];

function _now() { return Date.now(); }
function _slackSend() { try { return require('../scrapers/slack_send'); } catch (_) { return null; } }

/**
 * freshnessOf(contact) -> { hasProfile, retrievedAt, ageMs, stale }
 * Reads the enrichment timestamp a prior sync stored on the contact.
 */
function freshnessOf(contact, ttlMs) {
  const ttl = typeof ttlMs === 'number' ? ttlMs : DEFAULT_TTL_MS;
  const at = contact && (contact.slackProfileRetrievedAt || contact.profileRetrievedAt);
  if (!at) return { hasProfile: false, retrievedAt: null, ageMs: Infinity, stale: true };
  const ts = Date.parse(at);
  if (isNaN(ts)) return { hasProfile: false, retrievedAt: at, ageMs: Infinity, stale: true };
  const ageMs = _now() - ts;
  return { hasProfile: true, retrievedAt: at, ageMs, stale: ageMs > ttl };
}

/**
 * shouldEnrich(contact, opts) -> { enrich, reason }
 * Decides whether a Slack profile fetch is warranted (spec #9):
 *   - FIRST CONTACT (no stored profile) -> yes
 *   - STALE (older than TTL) -> yes
 *   - FORCE (operator request / high-risk action requires stronger identity) -> yes
 *   - otherwise (fresh profile within TTL) -> no, even when an identity-critical
 *     field is blank: the profile was already fetched, so remember it and skip
 *     until the TTL expires (use the Contact Book immediately; spec #9)
 */
function shouldEnrich(contact, opts) {
  opts = opts || {};
  if (opts.force) return { enrich: true, reason: 'force' };
  const fresh = freshnessOf(contact, opts.ttlMs);
  if (!fresh.hasProfile) return { enrich: true, reason: 'first-contact' };
  if (fresh.stale) return { enrich: true, reason: 'stale (' + Math.round(fresh.ageMs / 3600000) + 'h old)' };
  // High-risk action requires stronger identity confidence (spec #9).
  if (opts.highRiskAction) return { enrich: true, reason: 'high-risk action needs identity confidence' };
  // Fresh profile wins over blank fields: a re-fetch inside the TTL returns the
  // same profile and cannot fill them.
  if (opts.needClassification) {
    const missing = CRITICAL_FIELDS.filter(f => !contact || !String(contact[f] || '').trim());
    if (missing.length) return { enrich: false, reason: 'fresh profile within TTL (missing fields unfillable)' };
  }
  return { enrich: false, reason: 'fresh profile within TTL' };
}

/**
 * enrich(slackId, opts) -> { ok, profile?, skipped?, reason, error? }
 * Fetches the full Slack profile via the authenticated session. Best-effort;
 * never throws. Returns skipped:true when a fetch isn't warranted (the caller
 * then uses the existing Contact Book record).
 */
async function enrich(slackId, opts) {
  opts = opts || {};
  if (!slackId) return { ok: false, error: 'slackId required' };
  const contact = opts.contact || _findContact(slackId);
  const decision = shouldEnrich(contact, opts);
  if (!decision.enrich) return { ok: true, skipped: true, reason: decision.reason, profile: null };
  const ss = _slackSend();
  if (!ss || typeof ss.fetchUserProfile !== 'function') {
    return { ok: false, skipped: false, reason: decision.reason, error: 'slack profile fetch unavailable (non-app context)' };
  }
  let profile;
  try { profile = opts.schema ? await ss.fetchUserProfile(slackId, { schema: opts.schema }) : await ss.fetchUserProfile(slackId); }
  catch (e) { return { ok: false, reason: decision.reason, error: 'users.info failed: ' + e.message }; }
  if (!profile) return { ok: false, reason: decision.reason, error: 'no profile returned' };
  logger.info('[profile-enrich] enriched ' + slackId + ' (' + decision.reason + ')' + (profile.email ? ' email=' + profile.email : ''));
  return { ok: true, skipped: false, reason: decision.reason, profile };
}

function _findContact(slackId) {
  if (!store) return null;
  try {
    const key = String(slackId).trim().toLowerCase();
    const contacts = store.load('contacts', []) || [];
    return contacts.find(c => c.slackId && String(c.slackId).trim().toLowerCase() === key) || null;
  } catch (_) { return null; }
}

// Contact fields an automatic Slack write may set (DESIGN 12.2): SAFE metadata only. Never identity,
// scope, permissions, covering, auto-reply, phone, primaryForTickets or scopeVersion.
const SAFE_FIELDS = Object.freeze(['email', 'title', 'timezone', 'timezoneLabel', 'customFields', 'imageUrl',
  'photoUrls', 'slackTeamId', 'slackTeamName', 'slackFlags', 'slackLookup', 'slackPhone', 'slackProfileRetrievedAt']);

/**
 * safeMetadataPatch(profile, {company}) -> patch limited to SAFE_FIELDS. Undefined values are omitted so
 * the contact-book no-blank merge never sees a blank for a field Slack did not return.
 * `slackPhone` is Slack's own phone value; it never goes into `phone` (that is written only by a person).
 */
function safeMetadataPatch(profile, ctx) {
  const p = profile || {};
  const out = {};
  const put = (k, v) => { if (v !== undefined && v !== null && v !== '') out[k] = v; };
  put('email', p.email);
  put('title', p.title);
  put('timezone', p.timezone);
  put('timezoneLabel', p.timezoneLabel);
  if (p.customFields && Object.keys(p.customFields).length) out.customFields = p.customFields;
  put('imageUrl', p.imageUrl);
  if (p.photoUrls && (p.photoUrls.p72 || p.photoUrls.p192)) out.photoUrls = { p72: p.photoUrls.p72 || '', p192: p.photoUrls.p192 || '' };
  put('slackTeamId', p.team);
  put('slackTeamName', ctx && ctx.company);
  if (['isBot', 'deleted', 'isRestricted', 'isUltraRestricted', 'isStranger'].some(k => k in p)) {
    out.slackFlags = {
      bot: !!(p.isBot || p.isAppUser), deleted: !!p.deleted, guest: !!p.isRestricted,
      ultraGuest: !!p.isUltraRestricted, stranger: !!p.isStranger,
      connect: !!(p.isStranger || (p.team && ctx && ctx.ownTeamId && p.team !== ctx.ownTeamId)),
    };
  }
  put('slackPhone', p.slackPhone);
  put('slackProfileRetrievedAt', p.retrievedAt);
  if (p.source) out.slackLookup = p.deleted ? 'inactive' : 'ok';
  return out;
}

module.exports = { enrich, shouldEnrich, freshnessOf, safeMetadataPatch, SAFE_FIELDS, DEFAULT_TTL_MS, CRITICAL_FIELDS };
