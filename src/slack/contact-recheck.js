'use strict';
/**
 * slack/contact-recheck.js — 7-day Slack re-check of auto-added contacts (DESIGN 22).
 *
 * Reuses contact-sync.syncSender(slackId, {force:true, via:'recheck'}), which already enriches, classifies, applies the
 * AUTO/SUGGEST tiers with an automated ({operator:false}) write and logs identity changes. Manual locks stop it from
 * changing a locked field (the value becomes a suggestion). This module only decides WHO is due and WHEN, and it never
 * writes identityType or any permission itself.
 *
 *   auto-added  = autoAddedAt, or source 'dm-autoreply', or permissionSource 'dm-discovery' | 'auto-classified-v1'
 *   due         = now - (lastRecheckAt || addTime) >= 7 days; a transport failure is retried after 1 day
 *   tick        = hourly (unref'd), production leader only, Slack authenticated, at most 20 contacts, sequential
 *
 * Store key `contactRecheckState` (device-local): { version:1, lastTickAt, lastResult:{due, checked, failed} }.
 * Deps (injectable): { store, contactBook, sync, cluster, isAuthenticated, avatars, now (ms), logger, setInterval }.
 */

const DAY_MS = 24 * 3600 * 1000;
const RECHECK_MS = 7 * DAY_MS;
const RETRY_MS = DAY_MS;
const MAX_PER_TICK = 20;
const TICK_MS = 3600 * 1000;
const STATE_KEY = 'contactRecheckState';
const AUTO_SOURCES = ['dm-discovery', 'auto-classified-v1'];

function isAutoAdded(c) {
  if (!c || typeof c !== 'object') return false;
  return !!(c.autoAddedAt || c.source === 'dm-autoreply' || AUTO_SOURCES.includes(c.permissionSource));
}

function _ts(v) {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** Epoch ms of the add time (autoAddedAt, then addedAt, then createdAt), or null when unknown. */
function addTime(c) {
  return _ts(c.autoAddedAt) || _ts(c.addedAt) || _ts(c.createdAt);
}

/** Epoch ms when the next check is due, or null when the contact is not eligible. */
function dueAt(c) {
  if (!isAutoAdded(c) || typeof c.slackId !== 'string' || !c.slackId.trim()) return null;
  const last = _ts(c.lastRecheckAt);
  if (last !== null) return last + RECHECK_MS;
  const added = addTime(c);
  return added === null ? null : added + RECHECK_MS;
}

function dueContacts(contacts, nowMs, cap) {
  const out = [];
  for (const c of Array.isArray(contacts) ? contacts : []) {
    const d = dueAt(c);
    if (d !== null && d <= nowMs) out.push({ c, d });
  }
  out.sort((a, b) => a.d - b.d);
  return out.slice(0, typeof cap === 'number' ? cap : MAX_PER_TICK).map((x) => x.c);
}

function _deps(o) {
  const d = o || {};
  let logger = d.logger;
  if (!logger) { try { logger = require('../utils/logger').createLogger('contact-recheck'); } catch (_) { logger = null; } }
  if (!logger) logger = { info() {}, warn() {} };
  const slackSend = () => { try { return require('../scrapers/slack_send'); } catch (_) { return null; } };
  return {
    store: d.store || require('../store'),
    contactBook: d.contactBook || require('../services/contact-book'),
    sync: d.sync || require('./contact-sync'),
    cluster: d.cluster,
    isAuthenticated: d.isAuthenticated || (() => { const s = slackSend(); return !!(s && s.isAuthenticated && s.isAuthenticated()); }),
    avatars: d.avatars === undefined ? (() => { try { return require('./avatars').defaultService(); } catch (_) { return null; } })() : d.avatars,
    now: d.now || Date.now,
    logger,
    setInterval: d.setInterval || setInterval,
  };
}

function _isLeader(d) {
  try {
    const c = d.cluster || require('../cluster');
    return !c || typeof c.mayRunProduction !== 'function' || c.mayRunProduction() !== false;
  } catch (_) { return true; }
}

function _write(d, c, patch, via) {
  try { return d.contactBook.upsert(Object.assign({ id: c.id, slackId: c.slackId }, patch), { operator: false, via }); }
  catch (_) { return { ok: false }; }
}

/** One tick. Returns {ran, reason?, due, checked, failed}. Never throws. */
async function runOnce(deps) {
  const d = _deps(deps);
  if (!_isLeader(d)) return { ran: false, reason: 'not-leader' };
  if (!d.isAuthenticated()) return { ran: false, reason: 'not-authenticated' };
  const nowMs = d.now();
  let contacts;
  try { contacts = d.store.load('contacts', []); } catch (_) { contacts = []; }
  const list = dueContacts(contacts, nowMs, MAX_PER_TICK);
  const out = { ran: true, due: list.length, checked: 0, failed: 0 };
  for (const c of list) {
    let res;
    try { res = await d.sync.syncSender(c.slackId, { force: true, via: 'recheck', name: c.name }); }
    catch (_) { res = { ok: false }; }
    const failed = !res || res.ok === false;
    // Success: next check in 7 days. Transport error: lastRecheckAt is set so the next check is due in 1 day.
    const stamp = new Date(failed ? nowMs - (RECHECK_MS - RETRY_MS) : nowMs).toISOString();
    _write(d, c, { lastRecheckAt: stamp }, 'recheck');
    if (failed) { out.failed++; d.logger.warn('[contact-recheck] check failed for ' + c.slackId); continue; }
    out.checked++;
    _afterSync(d, c, nowMs);
  }
  if (list.length) {
    try {
      d.store.save(STATE_KEY, { version: 1, lastTickAt: new Date(nowMs).toISOString(), lastResult: { due: out.due, checked: out.checked, failed: out.failed } });
    } catch (_) { /* state is informational */ }
  }
  return out;
}

// After a good sync: a newly deactivated person becomes an "archive" suggestion (never an automatic archive),
// and a photo URL that changed lets the avatar module refetch.
function _afterSync(d, before, nowMs) {
  let after = null;
  try { after = (d.store.load('contacts', []) || []).find((x) => x && x.id === before.id) || null; } catch (_) { after = null; }
  if (!after) return;
  const gone = !!(after.slackFlags && after.slackFlags.deleted) || after.slackLookup === 'user_not_found' || after.slackLookup === 'inactive';
  if (gone && !after.archived) {
    try {
      const locks = require('../services/contact-locks');
      const r = locks.addSuggestion(after.suggestedChanges, 'archived', true,
        { source: 'recheck', at: new Date(nowMs).toISOString(), evidence: 'deactivated in Slack' });
      if (r.changed) _write(d, after, { suggestedChanges: r.map }, 'suggest');
    } catch (_) { /* suggestion is best effort */ }
  }
  const was = before.photoUrls && before.photoUrls.p72;
  const now = after.photoUrls && after.photoUrls.p72;
  if (now && now !== was && d.avatars && typeof d.avatars.ensureAvatar === 'function') {
    Promise.resolve().then(() => d.avatars.ensureAvatar(after.slackId, 72)).catch(() => {});
  }
}

/** Arms the hourly tick (unref'd). Returns the timer, or null. */
function start(ctx, deps) {
  const d = _deps(deps);
  const t = d.setInterval(() => { runOnce(deps).catch(() => { /* runOnce never throws; belt and braces */ }); }, TICK_MS);
  if (t && typeof t.unref === 'function') t.unref();
  return t;
}

module.exports = { start, runOnce, dueContacts, dueAt, isAutoAdded, RECHECK_MS, RETRY_MS, MAX_PER_TICK, TICK_MS, STATE_KEY };
