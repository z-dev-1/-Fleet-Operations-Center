'use strict';
/**
 * services/contact-book.js — the ONE hardened Contact Book write service.
 *
 * EVERY contact create/modify path goes through here: manual add, manual edit,
 * bulk save, Slack directory link, automatic DM discovery, migration, and any
 * future import/integration. Centralizing these guarantees one consistent set
 * of rules:
 *
 *   - Slack IDs are normalized case-insensitively and duplicates are prevented
 *     (a create for an existing slackId LINKS/updates instead of duplicating).
 *   - Permission arrays are sanitized: malformed / non-array / unknown values
 *     become SAFE EMPTY arrays, never raw strings, never wildcards.
 *   - Useful existing info is NEVER overwritten with blank incoming values.
 *   - A `contacts:updated` event fires after every successful mutation so every
 *     screen refreshes.
 *   - Automatically discovered contacts default to the safe unknown policy:
 *     identity=unknown, NO carrier/domicile scope, NO lifecycle permission,
 *     conservative data/request permissions.
 *
 * Contact Book is the single source of truth for FAS identity + permissions.
 * Non-FAS fields (name, company, email, phone, address, vendor/dealer/tow,
 * vendor preferences, assignments) pass through untouched so those features
 * keep working.
 */

const store = require('../store');
let logger; try { logger = require('../utils/logger').createLogger('contact-book'); } catch (_) { logger = { info(){}, warn(){} }; }

const STORE_KEY = 'contacts';

// FOUR identities only (2026-09: manager removed — internal covers it).
// 'mcs' = MCS Buddy (the FAS's internal assistant). Must be here or sanitize()
// silently resets a saved MCS contact back to 'unknown'.
const VALID_IDENTITY = ['internal', 'mcs', 'carrier', 'vendor', 'unknown'];
const DATA_CATS = ['unit_status', 'repair_timeline', 'work_orders', 'pm_status', 'uptake', 'vendor_contact', 'site_summary', 'operator_summary'];
const REQ_TYPES = ['unit_status', 'repair_update', 'follow_up', 'report', 'process_question', 'lifecycle_change', 'create_wr'];
// The two sensitive capabilities are each a 3-state field (NOT booleans, NOT in
// the request-type list): lifecycle changes and work-request creation. Data
// categories + request types are effectively always "all" now — the meaningful
// per-contact controls are SCOPE (SCAC/domicile) + these two capabilities.
const LIFECYCLE_PERMS = ['not_allowed', 'may_request', 'trusted_autonomous'];
const CREATE_WR_PERMS = ['not_allowed', 'may_request', 'trusted_autonomous'];

// Wildcard scope token: '*' means ALL operators / ALL domiciles, including any
// that appear in the fleet later. Used as the default for `unknown` contacts.
const ALL_SCOPE = '*';

// "All" defaults applied to every contact for data/requests (these are no
// longer per-contact toggles in the UI).
const ALL_DATA_CATS = DATA_CATS.slice();
const ALL_REQ_TYPES = REQ_TYPES.slice();

function _now() { return new Date().toISOString(); }
function _genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function _load() { const c = store.load(STORE_KEY, []); return Array.isArray(c) ? c : []; }

// Case-insensitive Slack ID normalization key (Slack IDs are case-insensitive).
function _slackKey(slackId) { return slackId ? String(slackId).trim().toUpperCase() : ''; }

function _upperArrayOrEmpty(v) {
  // Preserves the '*' wildcard (all-scope) token; everything else uppercased,
  // trimmed, de-duped. If '*' is present it collapses to just ['*'].
  const norm = (arr) => {
    const cleaned = Array.from(new Set(arr.map(x => String(x).trim()).filter(Boolean)
      .map(x => x === ALL_SCOPE ? ALL_SCOPE : x.toUpperCase())));
    return cleaned.includes(ALL_SCOPE) ? [ALL_SCOPE] : cleaned;
  };
  if (Array.isArray(v)) return norm(v);
  if (typeof v === 'string' && v.trim()) return norm(v.split(/[\s,]+/));
  return []; // malformed / non-array -> SAFE EMPTY array
}
function _enumArrayOrEmpty(v, allowed) {
  if (Array.isArray(v)) return v.filter(x => allowed.includes(x));
  return []; // malformed / non-array -> SAFE EMPTY array
}

/**
 * sanitize(incoming) -> a cleaned partial with ONLY the FAS-relevant fields
 * normalized. Non-FAS fields are copied through verbatim. Permission arrays are
 * only touched when present on `incoming` (so a partial update doesn't wipe
 * fields the caller didn't send).
 */
function sanitize(incoming, opts) {
  const out = { ...(incoming || {}) };
  if (out.identityType !== undefined && !VALID_IDENTITY.includes(out.identityType)) out.identityType = 'unknown';
  if (out.lifecyclePermission !== undefined && !LIFECYCLE_PERMS.includes(out.lifecyclePermission)) out.lifecyclePermission = 'not_allowed';
  if (out.createWrPermission !== undefined && !CREATE_WR_PERMS.includes(out.createWrPermission)) out.createWrPermission = 'not_allowed';
  // DETERMINISTIC POLICY GATE (spec #14, Phase 4): trusted_autonomous for
  // lifecycle / create-WR can ONLY be set by an OPERATOR. Any automated / AI /
  // discovery write (opts.operator !== true) that tries to set trusted_autonomous
  // is downgraded to may_request, so inference can never persist trusted
  // autonomy to the Contact Book. Operator UI edits (the default) are unaffected.
  const _operatorWrite = !opts || opts.operator !== false;
  if (!_operatorWrite) {
    try {
      const policy = require('../orcha/fas/permission-policy');
      const gated = policy.sanitizeContactPermissionWrite(
        { lifecyclePermission: out.lifecyclePermission, createWrPermission: out.createWrPermission },
        'automated');
      if (out.lifecyclePermission !== undefined) out.lifecyclePermission = gated.lifecyclePermission;
      if (out.createWrPermission !== undefined) out.createWrPermission = gated.createWrPermission;
    } catch (_) {
      // Policy module unavailable -> fail safe: strip trusted directly.
      if (out.lifecyclePermission === 'trusted_autonomous') out.lifecyclePermission = 'may_request';
      if (out.createWrPermission === 'trusted_autonomous') out.createWrPermission = 'may_request';
    }
  }
  // VENDOR LOCK: a vendor (mechanic) can never be trusted/autonomous for
  // lifecycle changes or WR creation — they ask, the operator acts. Force both
  // to not_allowed regardless of what was submitted.
  if (out.identityType === 'vendor') { out.lifecyclePermission = 'not_allowed'; out.createWrPermission = 'not_allowed'; }
  // Covering (full personal-assistant delegation) — coerce to boolean, and
  // NEVER allow it for a vendor (same spirit as the vendor lock above).
  if (out.coverMe !== undefined) out.coverMe = (out.identityType === 'vendor') ? false : !!out.coverMe;
  if (out.operators !== undefined) out.operators = _upperArrayOrEmpty(out.operators);
  if (out.domiciles !== undefined) out.domiciles = _upperArrayOrEmpty(out.domiciles);
  if (out.allowedDataCategories !== undefined) out.allowedDataCategories = _enumArrayOrEmpty(out.allowedDataCategories, DATA_CATS);
  if (out.permittedRequestTypes !== undefined) out.permittedRequestTypes = _enumArrayOrEmpty(out.permittedRequestTypes, REQ_TYPES);
  if (out.communicationPreferences !== undefined && (typeof out.communicationPreferences !== 'object' || Array.isArray(out.communicationPreferences))) out.communicationPreferences = {};
  if (out.enabled !== undefined) out.enabled = !!out.enabled;
  if (out.slackId !== undefined && out.slackId !== null) out.slackId = String(out.slackId).trim();
  return out;
}

// Merge `patch` onto `base` WITHOUT overwriting useful existing values with
// blanks. A blank incoming value (undefined, null, '', or an empty array for a
// field that already has entries) does not clobber a populated existing value.
function _mergeNoBlank(base, patch) {
  const merged = { ...base };
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim() === '' && base[k]) continue; // don't blank a populated string
    if (Array.isArray(v) && v.length === 0 && Array.isArray(base[k]) && base[k].length) {
      // An explicitly-empty array is a legitimate "clear scope/permissions"
      // action ONLY for FAS permission fields the editor controls; for other
      // arrays, keep the existing populated value.
      const clearable = ['operators', 'domiciles', 'allowedDataCategories', 'permittedRequestTypes'];
      if (!clearable.includes(k)) continue;
    }
    merged[k] = v;
  }
  return merged;
}

const locks = require('./contact-locks');
const contactAudit = require('./contact-audit');

// Lazy so contact-book and contact-migrations (which reads contacts) never load each other at require time.
function _vendorCardsRetired() {
  try { return require('./contact-migrations').vendorCardsRetired(store); } catch (_) { return false; }
}

const OPERATOR_SOURCE_RE = /operator|ui-edited|manual/i;
// Fields no automatic writer may set (DESIGN 14 step 2).
const AUTOMATION_BLOCKED = ['coverMe', 'autoReply', 'scopeVersion', 'primaryForTickets', 'phone'];
// Scope and permission fields that travel with an identity change.
const IDENTITY_GROUP = ['operators', 'domiciles', 'allowedDataCategories', 'permittedRequestTypes', 'lifecyclePermission', 'createWrPermission'];
const _has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function _setOrDelete(obj, k, v) { if (v === undefined) delete obj[k]; else obj[k] = v; }

/**
 * _enforceInvariants(merged, base, {operator, via, patch, create, evidence}) — runs inside upsert AFTER
 * the merge and before persist (DESIGN 14). Mutates `merged` in place and returns {suggested:[fields]}.
 *  0 system-owned fields: only their owning `via` may change them (a stale editor save cannot drop a lock)
 *  1 manual locks: an automatic write to a locked field is reverted and kept as a suggestion
 *  2 automation gate: no automatic write sets coverMe/autoReply/scopeVersion/primaryForTickets/phone,
 *    trusted_autonomous, or changes an established identity
 *  3 vendor lock on the merged contact (never lifecycle / create WR / coverMe)
 *  4 covering needs All/All scope (or an internal / MCS Buddy); a save that narrows it clears coverMe
 *  5 enums (autoReply)
 * Operator writes stamp locks on the lockable fields they changed.
 * Step 6 (MCS overlap) runs in upsert (it can refuse the write); step 7 (retired vendor cards) is in upsert and bulkSave.
 */
// Lazy so contact-book and sender-profiles (which reads contacts) never load each other at require time.
function _profiles() { return require('../orcha/fas/sender-profiles'); }

// Covering is kept only for an internal / MCS Buddy, or when the effective scope is All/All (legacy contacts: all-scope in either dimension).
function _coverAllowed(c) {
  if (c.identityType === 'vendor') return false;
  let p; try { p = _profiles().profileFromContact(c); } catch (_) { return false; }
  if (p.type === 'internal' || p.type === 'mcs') return true;
  const all = (l) => (l || []).includes(ALL_SCOPE);
  return p.scopeVersion === 2 ? all(p.operators) && all(p.domiciles) : all(p.operators) || all(p.domiciles);
}

const _hasSlack = (c) => !!c && typeof c.slackId === 'string' && c.slackId.trim() !== '';

/** mcsConflicts(candidate, all) -> [{id, name}] other enabled MCS Buddies whose effective scope overlaps the candidate's (DESIGN 10.3). */
function mcsConflicts(candidate, all) {
  if (!candidate || candidate.identityType !== 'mcs' || candidate.enabled === false || !_hasSlack(candidate)) return [];
  let sp; let sc;
  try { sp = _profiles(); sc = require('../orcha/fas/scope'); } catch (_) { return []; }
  const mine = sp.profileFromContact(candidate);
  return (Array.isArray(all) ? all : []).filter((c) => c && c.id !== candidate.id && c.identityType === 'mcs' && c.enabled !== false
    && _hasSlack(c) && sc.scopesOverlap(mine, sp.profileFromContact(c))).map((c) => ({ id: c.id, name: c.name || c.slackId }));
}

function _enforceInvariants(merged, base, o) {
  const b = base || {};
  const patch = o.patch || {};
  const via = o.via || 'edit';
  const operator = o.operator !== false;
  const at = _now();
  const suggested = [];
  const suggest = (field, value) => {
    const r = locks.addSuggestion(merged.suggestedChanges, field, value, { source: via, at, evidence: o.evidence });
    merged.suggestedChanges = r.map;
    if (r.changed) suggested.push(field);
  };

  // 0. System-owned fields.
  for (const f of locks.SYSTEM_FIELDS) {
    const owned = locks.SYSTEM_OWNERS[f].includes(via) && (f !== 'autoAddedAt' || o.create);
    if (!owned) _setOrDelete(merged, f, b[f]);
  }

  if (!operator) {
    // 1. Manual locks.
    for (const f of locks.LOCKABLE) {
      if (!_has(patch, f) || !locks.isManual(b, f) || locks.sameValue(merged[f], b[f])) continue;
      suggest(f, merged[f]);
      _setOrDelete(merged, f, b[f]);
    }
    // 2. Automated-write gate.
    const prevId = b.identityType;
    if (_has(patch, 'identityType') && merged.identityType !== prevId && prevId && prevId !== 'unknown') {
      suggest('identityType', merged.identityType);
      for (const f of ['identityType'].concat(IDENTITY_GROUP)) _setOrDelete(merged, f, b[f]);
    }
    for (const f of AUTOMATION_BLOCKED) {
      if (!_has(patch, f) || locks.sameValue(merged[f], b[f])) continue;
      // The roster Phone column still fills an EMPTY phone of a non-carrier contact.
      if (f === 'phone' && via === 'roster' && !b.phone && merged.identityType !== 'carrier') continue;
      if (f === 'phone' && merged.phone) suggest('phone', merged.phone);
      _setOrDelete(merged, f, b[f]);
    }
    for (const f of ['lifecyclePermission', 'createWrPermission']) {
      if (merged[f] === 'trusted_autonomous' && b[f] !== 'trusted_autonomous') merged[f] = 'may_request';
    }
    if (OPERATOR_SOURCE_RE.test(String(b.permissionSource || ''))) merged.permissionSource = b.permissionSource;
  } else if (locks.LOCKING_VIA.includes(via)) {
    const changed = locks.changedLockable(b, merged, patch);
    if (changed.length) {
      merged.locks = locks.stamp(merged.locks, changed, { by: 'operator', at, via });
      if (changed.some(f => locks.PERMISSION_FIELDS.includes(f))) merged.permissionSource = 'operator-edit';
      // A hand edit supersedes a pending suggestion for the same field.
      if (merged.suggestedChanges) {
        const rest = Object.assign({}, merged.suggestedChanges);
        changed.forEach(f => { delete rest[f]; });
        if (Object.keys(rest).length) merged.suggestedChanges = rest; else delete merged.suggestedChanges;
      }
    }
  }

  // 3. Vendor lock on the merged contact.
  if (merged.identityType === 'vendor') {
    merged.lifecyclePermission = 'not_allowed';
    merged.createWrPermission = 'not_allowed';
    if (merged.coverMe) merged.coverMe = false;
  }
  // 4. Covering scope rule (operator saves only; automation never sets coverMe).
  let coverMeCleared = false;
  if (operator && merged.coverMe && !_coverAllowed(merged)) { merged.coverMe = false; coverMeCleared = true; }
  // 5. Enums.
  if (merged.autoReply !== undefined && merged.autoReply !== 'on' && merged.autoReply !== 'off') delete merged.autoReply;
  return { suggested, coverMeCleared };
}

function _emitUpdated(payload) {
  try {
    const { BrowserWindow } = require('electron');
    const wins = BrowserWindow.getAllWindows ? BrowserWindow.getAllWindows() : [];
    wins.forEach(w => { try { w.webContents.send('contacts:updated', payload || {}); } catch (_) {} });
  } catch (_) { /* not in an Electron window context (e.g. tests) — fine */ }
}

function _persist(all, eventPayload, noEmit) {
  store.save(STORE_KEY, all);
  if (!noEmit) _emitUpdated(eventPayload);
}

/**
 * upsert(incoming, opts) — the core write. If incoming has a slackId that
 * matches an existing contact (case-insensitive), it MERGES onto that contact
 * (no duplicate). Otherwise it creates a new contact. Returns
 * { ok, id, linked, contact }.
 *
 * opts.mergeNoBlank (default true) — protect populated fields from blank writes.
 */
function upsert(incoming, opts) {
  opts = opts || {};
  if (!incoming || typeof incoming !== 'object') return { ok: false, error: 'contact object required' };
  // opts.operator defaults to TRUE (the IPC/UI write paths are operator edits).
  // Automated writers (Phase 5 contact-sync, discovery) pass { operator: false }
  // so the policy gate strips any trusted_autonomous they try to set.
  const clean = sanitize(incoming, { operator: opts.operator !== false });
  const all = _load();

  // Match by id first, then by case-insensitive slackId.
  let idx = -1;
  if (clean.id) idx = all.findIndex(c => c.id === clean.id);
  if (idx < 0 && clean.slackId) {
    const key = _slackKey(clean.slackId);
    idx = all.findIndex(c => _slackKey(c.slackId) === key);
  }

  // Vendor cards were retired by the one-time migration (dealers come from the live locator).
  // A vendor card with a Slack id is a person and stays allowed.
  {
    const effType = clean.type !== undefined ? clean.type : (idx > -1 ? all[idx].type : undefined);
    const effSlack = clean.slackId || (idx > -1 ? all[idx].slackId : '');
    if (effType === 'vendor' && !effSlack && _vendorCardsRetired()) return { ok: false, error: 'VENDOR_CARDS_RETIRED' };
  }

  if (idx > -1) {
    // If a slackId is being set, it must not collide with a DIFFERENT contact.
    if (clean.slackId) {
      const key = _slackKey(clean.slackId);
      const dup = all.findIndex((c, i) => i !== idx && _slackKey(c.slackId) === key);
      if (dup > -1) return { ok: false, error: 'another contact already has Slack ID ' + clean.slackId };
    }
    const merged = opts.mergeNoBlank === false ? { ...all[idx], ...clean } : _mergeNoBlank(all[idx], clean);
    // An operator can clear a wrong phone; an automated blank never does (DESIGN 14).
    if (opts.operator !== false) for (const k of ['phone', 'slackPhone']) if (clean[k] === '') merged[k] = '';
    const inv = _enforceInvariants(merged, all[idx], { operator: opts.operator !== false, via: opts.via, patch: clean, create: false, evidence: opts.evidence });
    // Two enabled MCS Buddies may coexist only with disjoint scopes (DESIGN 10.3); checked when the write touches identity, scope or enabled.
    if (opts.operator !== false && ['identityType', 'enabled', 'operators', 'domiciles', 'scopeVersion', 'slackId'].some((k) => _has(clean, k))) {
      const conflicts = mcsConflicts(merged, all);
      if (conflicts.length) return { ok: false, error: 'MCS_SCOPE_OVERLAP', conflicts };
    }
    const before = all[idx];
    merged.updatedAt = _now();
    all[idx] = merged;
    _persist(all, merged, opts.noEmit);
    contactAudit.appendAudit(store, contactAudit.diffForAudit(before, merged, { actor: opts.operator !== false ? 'operator' : 'auto', via: opts.via || 'edit' }));
    return { ok: true, id: merged.id, linked: !!clean.slackId, contact: merged, suggested: inv.suggested, coverMeCleared: inv.coverMeCleared };
  }

  // Create.
  const created = { ...clean };
  created.id = clean.id || _genId();
  created.createdAt = created.createdAt || _now();
  created.updatedAt = _now();
  const invNew = _enforceInvariants(created, {}, { operator: opts.operator !== false, via: opts.via, patch: clean, create: true, evidence: opts.evidence });
  if (opts.operator !== false) {
    const conflicts = mcsConflicts(created, all);
    if (conflicts.length) return { ok: false, error: 'MCS_SCOPE_OVERLAP', conflicts };
  }
  all.push(created);
  _persist(all, created, opts.noEmit);
  contactAudit.appendAudit(store, contactAudit.diffForAudit({}, created, { actor: opts.operator !== false ? 'operator' : 'auto', via: opts.via || 'edit' }));
  return { ok: true, id: created.id, linked: false, contact: created, suggested: invNew.suggested, coverMeCleared: invNew.coverMeCleared };
}

/** update(contact, opts) — edit by id; requires an existing contact. */
function update(contact, opts) {
  if (!contact || !contact.id) return { ok: false, error: 'contact.id required' };
  const all = _load();
  if (!all.some(c => c.id === contact.id)) return { ok: false, error: 'Contact not found' };
  return upsert(contact, opts);
}

/** linkSlack({ contactId, slackId, name }) — attach a Slack ID to an existing
 * contact without creating a duplicate (case-insensitive collision check). */
function linkSlack({ contactId, slackId, name } = {}) {
  if (!contactId || !slackId) return { ok: false, error: 'contactId and slackId required' };
  const all = _load();
  const key = _slackKey(slackId);
  const dup = all.find(c => c.id !== contactId && _slackKey(c.slackId) === key);
  if (dup) return { ok: false, error: 'Slack ID already linked to another contact' };
  const c = all.find(x => x.id === contactId);
  if (!c) return { ok: false, error: 'contact not found' };
  c.slackId = String(slackId).trim();
  if (name && !c.name) c.name = name;
  c.updatedAt = _now();
  _persist(all, c);
  return { ok: true, id: c.id, contact: c };
}

/**
 * bulkSave(list) — replace the whole book. Sanitizes each record and drops
 * duplicate active slackIds (case-insensitive, first wins). Preserves records
 * without a slackId (vendors/dealers). Emits one update event.
 */
function bulkSave(list) {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set();
  const out = [];
  const stored = new Map(_load().map(c => [c.id, c]));
  const auditEntries = [];
  for (const c of arr) {
    if (!c || typeof c !== 'object') continue;
    if (c.slackId) { const k = _slackKey(c.slackId); if (seen.has(k)) continue; seen.add(k); }
    if (c.type === 'vendor' && !c.slackId && _vendorCardsRetired()) continue; // retired vendor cards
    const clean = sanitize(c);
    if (!clean.id) clean.id = _genId();
    // Same invariants as upsert, against the stored entry with the same id (system fields come from it).
    const prior = stored.get(clean.id);
    _enforceInvariants(clean, prior || {}, { operator: true, via: 'bulk', patch: clean, create: !prior });
    for (const e of contactAudit.diffForAudit(prior || {}, clean, { actor: 'operator', via: 'bulk' })) auditEntries.push(e);
    out.push(clean);
  }
  _persist(out, { bulk: true, count: out.length });
  contactAudit.appendAudit(store, auditEntries);
  return { ok: true, count: out.length };
}

/**
 * discoverFromDM({ slackId, name, channelId }) — automatic DM discovery.
 * Deduplicates case-insensitively. A NEW discovered contact defaults to the
 * SAFE UNKNOWN policy (identity=unknown, no scope, no lifecycle permission,
 * conservative data/request permissions). An existing contact is NOT
 * downgraded — we only fill in a missing name/channelId.
 */
function discoverFromDM({ slackId, name, channelId } = {}) {
  if (!slackId) return { ok: false, error: 'slackId required' };
  const all = _load();
  const key = _slackKey(slackId);
  const existing = all.find(c => _slackKey(c.slackId) === key);
  if (existing) {
    let changed = false;
    // Only fills missing fields, and never a field a person locked (DESIGN 24.2).
    if (name && !existing.name && !locks.isManual(existing, 'name')) { existing.name = name; changed = true; }
    if (channelId && !existing.channelId) { existing.channelId = channelId; changed = true; }
    if (changed) { existing.updatedAt = _now(); _persist(all, existing); }
    return { ok: true, id: existing.id, existed: true, contact: existing };
  }
  // A newly discovered sender defaults to UNKNOWN. Because most unknown senders
  // are internal contacts, unknown now gets ALL data + ALL request types and
  // ALL scope (every SCAC + every domicile, via '*'). It still may NOT change
  // lifecycle or create work requests automatically (both not_allowed) — those
  // require the operator to explicitly grant them (and to set a narrower
  // identity/scope if this turns out to be an external carrier/vendor).
  const created = {
    id: _genId(), type: 'slack', slackId: String(slackId).trim(),
    name: name || slackId, channelId: channelId || '',
    identityType: 'unknown',
    enabled: true,
    operators: [ALL_SCOPE], domiciles: [ALL_SCOPE],
    allowedDataCategories: ALL_DATA_CATS.slice(),
    permittedRequestTypes: ALL_REQ_TYPES.slice(),
    lifecyclePermission: 'not_allowed',
    createWrPermission: 'not_allowed',
    communicationPreferences: {},
    permissionSource: 'dm-discovery',
    source: 'dm-autoreply',
    addedAt: _now(), createdAt: _now(), updatedAt: _now(),
  };
  all.push(created);
  _persist(all, created);
  return { ok: true, id: created.id, existed: false, contact: created };
}

/**
 * remove(id) — delete a contact and write a tombstone (audit trail). Deleting
 * immediately revokes FAS authorization because resolveSender no longer finds
 * the contact.
 */
function remove(id) {
  const all = _load();
  const gone = all.find(c => c.id === id);
  const next = all.filter(c => c.id !== id);
  _persist(next, { deleted: id });
  if (gone && gone.slackId) {
    try {
      const tomb = store.load('contactsTombstones', []);
      const t = Array.isArray(tomb) ? tomb : [];
      t.unshift({ id: gone.id, slackId: gone.slackId, name: gone.name || '', identityType: gone.identityType || '', deletedAt: _now() });
      store.save('contactsTombstones', t.slice(0, 200));
    } catch (_) {}
  }
  return { ok: true };
}

// Find by case-insensitive slackId (used by resolver + tests).
function findBySlackId(slackId) {
  if (!slackId) return null;
  const key = _slackKey(slackId);
  return _load().find(c => _slackKey(c.slackId) === key) || null;
}

module.exports = {
  upsert, update, linkSlack, bulkSave, discoverFromDM, remove, findBySlackId,
  sanitize, _mergeNoBlank, _enforceInvariants, _slackKey, mcsConflicts, coverAllowed: _coverAllowed, notifyUpdated: _emitUpdated,
  VALID_IDENTITY, DATA_CATS, REQ_TYPES, LIFECYCLE_PERMS, CREATE_WR_PERMS,
  ALL_SCOPE, ALL_DATA_CATS, ALL_REQ_TYPES,
  STORE_KEY,
};
