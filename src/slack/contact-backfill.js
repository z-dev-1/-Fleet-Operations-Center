'use strict';
/**
 * slack/contact-backfill.js — fills in Slack profile metadata for contacts that have a slackId (DESIGN 12.3).
 *
 * METADATA ONLY. The patch is built from profile-enrichment.SAFE_FIELDS, so it can never carry identityType,
 * operators, domiciles, any *Permission, coverMe, enabled, autoReply, phone, primaryForTickets or scopeVersion.
 * It writes with {operator:false, via:'backfill'} and deliberately does NOT call contact-sync.syncSender
 * (that path can auto-apply an identity). Sequential, so the Slack lane paces it (users.info 100/min).
 * One failing contact never stops the pass.
 *
 * Deps (all injectable): { slack:{fetchUserProfileDetailed}, contactBook:{upsert}, store, teamCache, now,
 * logger, emit(channel, payload), cluster, isAuthenticated() }.
 */

const enrichment = require('./profile-enrichment');

const BACKFILL_VERSION = 1;
const STATE_KEY = 'slackBackfillState';
const PROGRESS_CHANNEL = 'people:backfill-progress';

function _deps(o) {
  const d = o || {};
  const slack = d.slack || require('../scrapers/slack_send');
  let logger = d.logger;
  if (!logger) { try { logger = require('../utils/logger').createLogger('contact-backfill'); } catch (_) { logger = null; } }
  if (!logger) logger = { info() {}, warn() {} };
  const store = d.store || require('../store');
  return {
    slack,
    contactBook: d.contactBook || require('../services/contact-book'),
    store,
    teamCache: d.teamCache || require('./team-cache').createTeamCache({ store, slack, logger }),
    now: d.now || (() => new Date().toISOString()),
    logger,
    emit: d.emit || _emitToWindows,
    cluster: d.cluster,
    // Row-size photos are fetched as people are filled in. Production only: with an injected `slack` (tests) none is used unless passed.
    avatars: d.avatars !== undefined ? d.avatars : (d.slack ? null : (() => { try { return require('./avatars').defaultService(); } catch (_) { return null; } })()),
    isAuthenticated: d.isAuthenticated || (() => (typeof slack.isAuthenticated === 'function' ? slack.isAuthenticated() : false)),
  };
}

function _emitToWindows(channel, payload) {
  try {
    const { BrowserWindow } = require('electron');
    const wins = BrowserWindow.getAllWindows ? BrowserWindow.getAllWindows() : [];
    wins.forEach((w) => { try { w.webContents.send(channel, payload); } catch (_) { /* window gone */ } });
  } catch (_) { /* no Electron window context (tests) */ }
}

function _needs(c) {
  return !c.email || !c.title || !c.timezone || !c.slackProfileRetrievedAt ||
    !(c.photoUrls && (c.photoUrls.p72 || c.photoUrls.p192));
}

/** Contacts with a slackId that lack email, title, timezone, photo URLs or a retrieved-at stamp (all, when force). */
function candidates(contacts, force) {
  const list = Array.isArray(contacts) ? contacts : [];
  return list.filter((c) => c && typeof c.slackId === 'string' && c.slackId.trim() && (force || _needs(c)));
}

function _state(store) {
  const s = store.load(STATE_KEY, null);
  return s && typeof s === 'object' && !Array.isArray(s) ? s : { version: 1 };
}

/**
 * backfillContacts({force, onProgress}, deps) -> {ok, total, done, failed, gone}
 * `gone` counts people Slack reports as user_not_found / account_inactive (recorded in slackLookup).
 */
async function backfillContacts(opts, deps) {
  const o = opts || {};
  const d = _deps(deps);
  let all;
  try { all = d.store.load('contacts', []); } catch (_) { all = []; }
  const list = candidates(all, !!o.force);
  const result = { ok: true, total: list.length, done: 0, failed: 0, gone: 0 };
  const progress = (extra) => {
    const p = Object.assign({ done: result.done + result.failed + result.gone, total: result.total }, extra || {});
    try { if (typeof o.onProgress === 'function') o.onProgress(p); } catch (_) { /* caller bug */ }
    d.emit(PROGRESS_CHANNEL, p);
  };
  if (!list.length) { progress(); return result; }

  let schema = {};
  try { schema = await d.teamCache.schemaLabels({ force: true }); } catch (_) { schema = {}; }
  let ownTeamId = '';
  try { ownTeamId = await d.teamCache.ensureOwnTeamId(); } catch (_) { ownTeamId = ''; }

  for (const c of list) {
    try {
      const r = await d.slack.fetchUserProfileDetailed(c.slackId, { schema });
      let patch;
      if (r && r.ok && r.profile) {
        const company = await d.teamCache.companyFor(r.profile.team, { isStranger: r.profile.isStranger });
        patch = enrichment.safeMetadataPatch(r.profile, { company: company || undefined, ownTeamId });
        result.done++;
      } else if (r && (r.error === 'user_not_found' || r.error === 'account_inactive')) {
        patch = { slackLookup: r.error === 'user_not_found' ? 'user_not_found' : 'inactive', slackProfileRetrievedAt: d.now() };
        result.gone++;
      } else {
        result.failed++;
        d.logger.warn('[contact-backfill] lookup failed for ' + c.slackId);
        progress();
        continue;
      }
      const w = d.contactBook.upsert(Object.assign({ id: c.id, slackId: c.slackId }, patch), { operator: false, via: 'backfill' });
      if (!w || !w.ok) { result.failed++; if (patch.slackLookup) result.gone--; else result.done--; d.logger.warn('[contact-backfill] write failed for ' + c.slackId); }
      else if (d.avatars && patch.photoUrls) await d.avatars.ensureAvatar(c.slackId, 72);
    } catch (e) {
      result.failed++;
      d.logger.warn('[contact-backfill] error for ' + c.slackId + ': ' + (e && e.code ? e.code : 'error'));
    }
    progress();
  }
  try {
    d.store.save(STATE_KEY, Object.assign(_state(d.store), {
      version: 1, doneVersion: BACKFILL_VERSION, lastRunAt: d.now(),
      lastResult: { total: result.total, done: result.done, failed: result.failed, gone: result.gone },
    }));
  } catch (e) { d.logger.warn('[contact-backfill] state save failed'); }
  return result;
}

/**
 * autoRun(deps) — the one automatic pass. Runs when the contact migration marker exists, Slack is
 * authenticated, this host is the production leader, and slackBackfillState.doneVersion is behind.
 */
async function autoRun(deps) {
  const d = _deps(deps);
  let mig = null;
  try { mig = d.store.load('contactsMigrationState', null); } catch (_) { mig = null; }
  if (!mig || !mig.vendorWipe || !mig.vendorWipe.done) return { ran: false, reason: 'migration-pending' };
  if (_state(d.store).doneVersion >= BACKFILL_VERSION) return { ran: false, reason: 'already-done' };
  let leader = true;
  try {
    const c = d.cluster || require('../cluster');
    leader = !c || typeof c.mayRunProduction !== 'function' || c.mayRunProduction() !== false;
  } catch (_) { leader = true; }
  if (!leader) return { ran: false, reason: 'not-leader' };
  if (!d.isAuthenticated()) return { ran: false, reason: 'not-authenticated' };
  const r = await backfillContacts({}, deps);
  return { ran: true, result: r };
}

module.exports = { backfillContacts, autoRun, candidates, BACKFILL_VERSION, STATE_KEY, PROGRESS_CHANNEL };
