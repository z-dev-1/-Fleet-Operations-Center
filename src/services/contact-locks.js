'use strict';
/**
 * services/contact-locks.js — per-field manual locks and suggested changes (DESIGN 24).
 *
 * A lock records that a person set a field, so no automatic writer may change it:
 *   contact.locks = { [field]: { by:'operator'|'migration', at, via } }
 * An automatic value that would have changed a locked field is kept as a suggestion:
 *   contact.suggestedChanges = { [field]: { value, source, at, evidence } }   (cap 10, newest wins)
 *
 * Pure helpers. contact-book.upsert (_enforceInvariants) is the only caller that persists.
 */

const LOCKABLE = [
  'identityType', 'operators', 'domiciles', 'scopeVersion', 'lifecyclePermission', 'createWrPermission',
  'coverMe', 'autoReply', 'enabled', 'phone', 'primaryForTickets', 'hidden', 'archived',
  'name', 'organization', 'title', 'email',
];

// Fields with exactly one owning writer, identified by the `via` option of upsert (DESIGN 14 step 0).
const SYSTEM_OWNERS = {
  locks: ['unlock'],
  suggestedChanges: ['suggest', 'accept-suggestion', 'dismiss-suggestion'],
  autoAddedAt: ['discovery'],
  lastRecheckAt: ['recheck'],
  lastManualReplyAt: ['reply-seen'],
  roleSuggestionDismissed: ['dismiss-suggestion'],
};
const SYSTEM_FIELDS = Object.keys(SYSTEM_OWNERS);

// Operator writes with these `via` values stamp locks (an editor save, a role change, a bulk edit, an accepted suggestion).
const LOCKING_VIA = ['edit', 'role', 'bulk', 'suggestion-accept'];

// Changing any of these by hand also marks the contact as operator-set for identity-resolver.
const PERMISSION_FIELDS = ['identityType', 'operators', 'domiciles', 'scopeVersion', 'lifecyclePermission', 'createWrPermission', 'coverMe'];

const SUGGESTION_CAP = 10;

function _empty(v) {
  return v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && v.length === 0);
}

/** Value equality for lockable fields; blank values (undefined, null, '', [], false) are all equal. */
function sameValue(a, b) {
  if (_empty(a) && _empty(b)) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function isManual(contact, field) {
  return !!(contact && contact.locks && typeof contact.locks === 'object' && contact.locks[field]);
}

function lockedFields(contact) {
  return contact && contact.locks && typeof contact.locks === 'object' ? Object.keys(contact.locks) : [];
}

/** LOCKABLE fields present in `patch` whose merged value differs from the stored one (or is new). */
function changedLockable(base, merged, patch) {
  const b = base || {};
  return LOCKABLE.filter((f) => Object.prototype.hasOwnProperty.call(patch || {}, f) && !sameValue(merged[f], b[f]));
}

/** New locks object: the existing locks plus `fields` stamped with {by, at, via}. */
function stamp(existingLocks, fields, meta) {
  const out = Object.assign({}, existingLocks && typeof existingLocks === 'object' ? existingLocks : {});
  for (const f of fields) out[f] = { by: meta.by, at: meta.at, via: meta.via };
  return out;
}

/**
 * Returns a new suggestedChanges map with `field` set (one per field, newest wins, cap 10).
 * `changed` is false when the same value was already suggested (the stored entry is kept).
 */
function addSuggestion(existing, field, value, meta) {
  const cur = existing && typeof existing === 'object' ? existing : {};
  const prev = cur[field];
  if (prev && JSON.stringify(prev.value) === JSON.stringify(value)) return { map: cur, changed: false };
  const next = Object.assign({}, cur);
  next[field] = { value, source: meta.source, at: meta.at, evidence: meta.evidence === undefined ? null : meta.evidence };
  const keys = Object.keys(next);
  if (keys.length > SUGGESTION_CAP) {
    keys.sort((x, y) => String(next[x].at).localeCompare(String(next[y].at)));
    for (const k of keys.slice(0, keys.length - SUGGESTION_CAP)) delete next[k];
  }
  return { map: next, changed: true };
}

module.exports = {
  LOCKABLE, SYSTEM_OWNERS, SYSTEM_FIELDS, LOCKING_VIA, PERMISSION_FIELDS, SUGGESTION_CAP,
  sameValue, isManual, lockedFields, changedLockable, stamp, addSuggestion,
};
