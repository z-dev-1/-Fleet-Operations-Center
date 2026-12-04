'use strict';
/**
 * services/contact-migrations.js — one-time Contact Book migration (DESIGN 6).
 *
 * runContactBookMigration(deps) runs three idempotent steps in a fixed order, each with its own marker
 * in the `contactsMigrationState` store key:
 *   1. legacy sender profiles -> contacts (sender-profiles.migrateSenderProfilesToContacts)
 *   2. stamp manual roles as locked (contact-locks, by:'migration')
 *   3. vendor wipe: remove vendor cards that have no slackId (the live dealer locator replaced them)
 * A verified backup (full contacts, sender profiles) is written BEFORE any change; if it cannot be
 * written and read back identically, nothing changes and the next launch retries.
 *
 * Synchronous (store and fs sync calls only): no Slack, no network, no window. Never throws.
 * Logs carry counts and the backup directory only, never names, addresses or phone numbers.
 */

const path = require('path');

const STATE_KEY = 'contactsMigrationState';
const CONTACTS_KEY = 'contacts';
const OPERATOR_RE = /operator|ui-edited|manual|migrated-v/i;
const STEP2_FIELDS = ['identityType', 'operators', 'domiciles', 'lifecyclePermission', 'createWrPermission', 'coverMe'];

function _deps(d) {
  const o = d || {};
  const store = o.store || require('../store');
  let logger = o.logger;
  if (!logger) { try { logger = require('../utils/logger').createLogger('contact-migration'); } catch (_) { logger = null; } }
  if (!logger) logger = { info() {}, warn() {}, error() {} };
  return {
    store,
    fs: o.fs || require('fs'),
    now: o.now || (() => new Date().toISOString()),
    dataDir: o.dataDir || require('../config/paths').P.dataDir,
    logger,
    senderProfiles: o.senderProfiles || require('../orcha/fas/sender-profiles'),
    emit: o.emit || _emitBulk,
  };
}

function _emitBulk() {
  try {
    const { BrowserWindow } = require('electron');
    const wins = BrowserWindow.getAllWindows ? BrowserWindow.getAllWindows() : [];
    wins.forEach((w) => { try { w.webContents.send('contacts:updated', { bulk: true }); } catch (_) { /* window gone */ } });
  } catch (_) { /* no Electron window context (tests, startup) */ }
}

function _state(store) {
  const s = store.load(STATE_KEY, null);
  return s && typeof s === 'object' && !Array.isArray(s) ? s : { version: 1 };
}

function _stamp(iso) { return String(iso).replace(/:/g, '-'); }

/** Writes `<file>.tmp`, renames, reads back and parses. Returns the parsed value. */
function _writeVerified(fs, file, value) {
  const text = JSON.stringify(value);
  fs.writeFileSync(file + '.tmp', text);
  fs.renameSync(file + '.tmp', file);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function _backupDir(d) { return path.join(d.dataDir, 'backups', 'contact-book-redesign'); }

/** Step 0: full contacts + sender profiles, written and verified. Returns {ok, dir} or {ok:false}. */
function _writeBackup(d, contacts) {
  try {
    const dir = _backupDir(d);
    d.fs.mkdirSync(dir, { recursive: true });
    const iso = _stamp(d.now());
    const back = _writeVerified(d.fs, path.join(dir, 'contacts-' + iso + '.json'), contacts);
    if (!Array.isArray(back) || back.length !== contacts.length || JSON.stringify(back) !== JSON.stringify(contacts)) throw new Error('contacts backup mismatch');
    const profiles = d.store.load('slackSenderProfiles', {});
    const pb = _writeVerified(d.fs, path.join(dir, 'sender-profiles-' + iso + '.json'), profiles);
    if (JSON.stringify(pb) !== JSON.stringify(profiles)) throw new Error('sender-profiles backup mismatch');
    return { ok: true, dir };
  } catch (e) {
    d.logger.error('[contact-migration] backup failed: ' + (e && e.message));
    return { ok: false };
  }
}

function _isVendorCard(c) { return !!c && c.type === 'vendor' && !c.slackId; }

/** Which fields of `c` step 2 locks (empty when nothing a human set is evident). */
function _lockFieldsFor(c, autoToInternal) {
  if (!c || typeof c !== 'object' || c.type === 'domicile') return [];
  const src = String(c.permissionSource || '');
  const isMcs = c.identityType === 'mcs';
  const hasScope = (Array.isArray(c.operators) && c.operators.length) || (Array.isArray(c.domiciles) && c.domiciles.length);
  const externalWithScope = (c.identityType === 'carrier' || c.identityType === 'vendor') && hasScope && !/auto-classified/i.test(src);
  const manual = OPERATOR_RE.test(src) || isMcs || externalWithScope;
  const fields = manual ? STEP2_FIELDS.filter((f) => c[f] !== undefined) : [];
  // The user corrected an automatic "internal" back: the log shows the automatic change and the type differs.
  if (!fields.includes('identityType') && c.identityType && c.slackId && autoToInternal.has(String(c.slackId).toUpperCase())
      && c.identityType !== 'internal') fields.push('identityType');
  return fields;
}

function _autoInternalSet(store) {
  const set = new Set();
  try {
    const log = store.load('slackIdentityChangeLog', []);
    for (const e of (Array.isArray(log) ? log : [])) {
      if (e && e.change === 'identity' && e.to === 'internal' && e.slackId) set.add(String(e.slackId).toUpperCase());
    }
  } catch (_) { /* no log */ }
  return set;
}

function _countKinds(list) {
  const kept = { slack: 0, domicile: 0, other: 0 };
  for (const c of list) {
    if (c && c.slackId) kept.slack++;
    else if (c && c.type === 'domicile') kept.domicile++;
    else kept.other++;
  }
  return kept;
}

/**
 * runContactBookMigration(deps) -> { ok, noop?, code?, steps:{legacyProfiles,manualLocks,vendorWipe}, swept }
 * deps (all optional, injectable for tests): store, fs, now, dataDir, logger, senderProfiles, emit.
 */
function runContactBookMigration(deps) {
  let d;
  try { d = _deps(deps); } catch (e) { return { ok: false, code: 'DEPS_UNAVAILABLE' }; }
  try {
    const state = _state(d.store);
    const pending = ['legacyProfiles', 'manualLocks', 'vendorWipe'].filter((k) => !(state[k] && state[k].done));
    const out = { ok: true, noop: pending.length === 0, steps: {}, swept: 0 };
    if (pending.length) {
      const res = _runSteps(d, state, pending, out);
      if (!res.ok) return res;
    }
    out.swept = sweepResurrectedVendors(deps).removed;
    return out;
  } catch (e) {
    d.logger.error('[contact-migration] failed: ' + (e && e.message));
    return { ok: false, code: 'FAILED' };
  }
}

function _runSteps(d, state, pending, out) {
  const contacts0 = d.store.load(CONTACTS_KEY, []);
  if (!Array.isArray(contacts0)) { d.logger.error('[contact-migration] BAD_CONTACTS'); return { ok: false, code: 'BAD_CONTACTS' }; }

  // Shared backup BEFORE the first step that changes anything.
  const backup = _writeBackup(d, contacts0);
  if (!backup.ok) return { ok: false, code: 'BACKUP_FAILED' };
  state.backupDir = backup.dir;

  // Step 1: legacy sender profiles -> contacts (runs first so a merged profile is in the backup above).
  if (pending.includes('legacyProfiles')) {
    let r = null;
    try { r = d.senderProfiles.migrateSenderProfilesToContacts(); } catch (e) { r = { aborted: 'threw', failures: [String(e && e.message)] }; }
    if (r && !r.aborted) {
      state.legacyProfiles = { done: true, at: d.now(), result: { merged: r.merged || 0, created: r.created || 0, failures: (r.failures || []).length } };
      d.store.save(STATE_KEY, state);
      out.steps.legacyProfiles = 'done';
    } else {
      d.logger.warn('[contact-migration] legacy profile step aborted, will retry next launch');
      out.steps.legacyProfiles = 'aborted';
    }
  }

  // Steps 2 and 3 work on one in-memory copy and are saved together (one write).
  const all = d.store.load(CONTACTS_KEY, []);
  if (!Array.isArray(all)) { d.logger.error('[contact-migration] BAD_CONTACTS'); return { ok: false, code: 'BAD_CONTACTS' }; }
  const originalJson = all.map((c) => JSON.stringify(c));
  let working = all.map((c) => (c && typeof c === 'object' ? Object.assign({}, c) : c));
  const at = d.now();
  let locked = 0;

  if (pending.includes('manualLocks')) {
    const auto = _autoInternalSet(d.store);
    working = working.map((c) => {
      const fields = _lockFieldsFor(c, auto).filter((f) => !(c.locks && c.locks[f]));
      if (!fields.length) return c;
      const nl = Object.assign({}, c.locks || {});
      for (const f of fields) nl[f] = { by: 'migration', at, via: 'migration' };
      locked++;
      return Object.assign({}, c, { locks: nl });
    });
  }

  let vendors = [];
  if (pending.includes('vendorWipe')) {
    vendors = working.filter(_isVendorCard);
    if (vendors.length) {
      try {
        const file = path.join(_backupDir(d), 'vendors-only-' + _stamp(d.now()) + '.json');
        const back = _writeVerified(d.fs, file, { count: vendors.length, vendors });
        if (!back || back.count !== vendors.length || !Array.isArray(back.vendors) || back.vendors.length !== vendors.length) throw new Error('vendors backup mismatch');
      } catch (e) {
        d.logger.error('[contact-migration] vendors backup failed: ' + (e && e.message));
        return { ok: false, code: 'BACKUP_FAILED' };
      }
    }
    const removeSet = new Set(vendors);
    const kept = working.filter((c) => !removeSet.has(c));
    // The wipe changes nothing but the removal: every kept entry equals its pre-wipe form.
    if (kept.length !== working.length - vendors.length) return { ok: false, code: 'VERIFY_FAILED' };
    working = kept;
  }

  const changed = locked > 0 || vendors.length > 0 || working.length !== all.length
    || working.some((c, i) => JSON.stringify(c) !== originalJson[i]);
  if (changed && (pending.includes('manualLocks') || pending.includes('vendorWipe'))) {
    d.store.save(CONTACTS_KEY, working);
    const back = d.store.load(CONTACTS_KEY, []);
    if (!Array.isArray(back) || back.length !== working.length) {
      d.logger.error('[contact-migration] contacts save did not verify');
      return { ok: false, code: 'VERIFY_FAILED' };
    }
    d.emit();
  }
  if (pending.includes('manualLocks')) {
    state.manualLocks = { done: true, at, locked };
    out.steps.manualLocks = 'done';
  }
  if (pending.includes('vendorWipe')) {
    const keptSlackIdVendors = working.filter((c) => c && c.type === 'vendor' && c.slackId).length;
    state.vendorWipe = { done: true, at, backupDir: backup.dir, removed: vendors.length, keptSlackIdVendors, kept: _countKinds(working) };
    out.steps.vendorWipe = 'done';
    d.logger.info('[contact-migration] vendor wipe: removed=' + vendors.length + ' keptWithSlackId=' + keptSlackIdVendors + ' backup=' + backup.dir);
  }
  d.store.save(STATE_KEY, state);
  return { ok: true };
}

/**
 * Removes vendor cards without a slackId that reappeared after the wipe (a host that had not migrated
 * synced them in). Writes `vendors-resurrected-<ISO>.json` first. Does nothing before the wipe is done.
 */
function sweepResurrectedVendors(deps) {
  let d;
  try { d = _deps(deps); } catch (_) { return { removed: 0 }; }
  try {
    const state = _state(d.store);
    if (!(state.vendorWipe && state.vendorWipe.done)) return { removed: 0 };
    const all = d.store.load(CONTACTS_KEY, []);
    if (!Array.isArray(all)) return { removed: 0 };
    const gone = all.filter(_isVendorCard);
    if (!gone.length) return { removed: 0 };
    const dir = _backupDir(d);
    d.fs.mkdirSync(dir, { recursive: true });
    const back = _writeVerified(d.fs, path.join(dir, 'vendors-resurrected-' + _stamp(d.now()) + '.json'), { count: gone.length, vendors: gone });
    if (!back || back.count !== gone.length) throw new Error('resurrected backup mismatch');
    d.store.save(CONTACTS_KEY, all.filter((c) => !_isVendorCard(c)));
    d.emit();
    d.logger.info('[contact-migration] swept ' + gone.length + ' resurrected vendor card(s)');
    return { removed: gone.length };
  } catch (e) {
    d.logger.error('[contact-migration] sweep failed: ' + (e && e.message));
    return { removed: 0 };
  }
}

/** True once the vendor wipe marker is set (read once, then cached; only a positive result is cached). */
let _retiredCache = false;
function vendorCardsRetired(store) {
  if (_retiredCache) return true;
  try {
    const s = (store || require('../store')).load(STATE_KEY, null);
    if (s && s.vendorWipe && s.vendorWipe.done) _retiredCache = true;
  } catch (_) { /* unreadable marker: not retired */ }
  return _retiredCache;
}
function _resetRetiredCache() { _retiredCache = false; }

/** Registers the sweep to run after a cluster sync applies the `contacts` key. */
function registerSyncSweep(deps, syncEngine) {
  const eng = syncEngine || require('../cluster/sync-engine');
  eng.setPostApply(CONTACTS_KEY, () => { sweepResurrectedVendors(deps); });
}

module.exports = { runContactBookMigration, sweepResurrectedVendors, vendorCardsRetired, registerSyncSweep, _resetRetiredCache, STATE_KEY };
