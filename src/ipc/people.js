'use strict';
/**
 * ipc/people.js — People tab handlers for manual locks and suggested changes (DESIGN 24.2).
 *
 *   contacts:accept-suggestion {id, field}   apply the suggested value as an operator write (locks it)
 *   contacts:dismiss-suggestion {id, field}  drop the suggestion
 *   contacts:unlock {id, field}              "Let the app update this again"
 *   contacts:role-preview {id, role, scope?}                       what a role change would write
 *   contacts:role-apply {id, role, scope?, expectHash, demoteConflicting?}
 *   contacts:bulk-preview {ids[<=200], change}                     old -> new for every selected contact
 *   contacts:bulk-apply {ids, change, expectHash}
 *   people:history {contactId?, limit?}                            audit log + automatic identity log, merged
 *   people:overview                                                "who can do what" counts per role
 *   people:needs-reply                                             {contactId: n} messages left for a manual reply
 *   people:mark-handled {contactId}                                clears "Needs reply" (operator write, audited)
 *
 * Every handler validates its input, rejects extra keys, returns {ok:false, code} instead of throwing,
 * writes through the one contact-book service, and appends an audit entry (no field values in logs).
 */

const locks = require('../services/contact-locks');
const presets = require('../orcha/fas/role-presets');
const scopeMod = require('../orcha/fas/scope');
const contactAudit = require('../services/contact-audit');

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CODE_RE = /^(\*|[A-Za-z0-9_-]{1,16})$/;
const BULK_MAX = 200;
const BULK_KEYS = ['role', 'scope', 'lifecyclePermission', 'createWrPermission', 'coverMe', 'autoReply', 'enabled'];

const bad = (field) => ({ ok: false, code: 'INVALID_INPUT', field });
const _isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function _validate(input) {
  if (!_isPlain(input)) return bad('input');
  for (const k of Object.keys(input)) if (k !== 'id' && k !== 'field') return bad(k);
  if (typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.id)) return bad('id');
  if (typeof input.field !== 'string' || !locks.LOCKABLE.includes(input.field)) return bad('field');
  return null;
}

function _validScope(s) {
  if (!_isPlain(s)) return false;
  for (const k of Object.keys(s)) if (k !== 'operators' && k !== 'domiciles') return false;
  return ['operators', 'domiciles'].every((k) => Array.isArray(s[k]) && s[k].length <= 100 && s[k].every((x) => typeof x === 'string' && CODE_RE.test(x.trim())));
}

function _validateRoleInput(input, applying) {
  if (!_isPlain(input)) return bad('input');
  const allowed = ['id', 'role', 'scope'].concat(applying ? ['expectHash', 'demoteConflicting'] : []);
  for (const k of Object.keys(input)) if (!allowed.includes(k)) return bad(k);
  if (typeof input.id !== 'string' || !ID_RE.test(input.id)) return bad('id');
  if (!presets.ROLES.includes(input.role)) return bad('role');
  if (input.scope !== undefined && !_validScope(input.scope)) return bad('scope');
  if (applying) {
    if (typeof input.expectHash !== 'string' || !/^[a-f0-9]{16}$/.test(input.expectHash)) return bad('expectHash');
    if (input.demoteConflicting !== undefined && typeof input.demoteConflicting !== 'boolean') return bad('demoteConflicting');
  }
  return null;
}

function _validateBulkInput(input, applying) {
  if (!_isPlain(input)) return bad('input');
  for (const k of Object.keys(input)) if (k !== 'ids' && k !== 'change' && !(applying && k === 'expectHash')) return bad(k);
  if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > BULK_MAX || !input.ids.every((i) => typeof i === 'string' && ID_RE.test(i))) return bad('ids');
  const ch = input.change;
  if (!_isPlain(ch) || Object.keys(ch).length === 0) return bad('change');
  for (const k of Object.keys(ch)) if (!BULK_KEYS.includes(k)) return bad('change.' + k);
  if (ch.role !== undefined && !presets.ROLES.includes(ch.role)) return bad('change.role');
  if (ch.scope !== undefined && !_validScope(ch.scope)) return bad('change.scope');
  // Trusted is never set in bulk: it needs the per-contact confirm in Advanced.
  for (const k of ['lifecyclePermission', 'createWrPermission']) if (ch[k] !== undefined && !['not_allowed', 'may_request'].includes(ch[k])) return bad('change.' + k);
  for (const k of ['coverMe', 'enabled']) if (ch[k] !== undefined && typeof ch[k] !== 'boolean') return bad('change.' + k);
  if (ch.autoReply !== undefined && ch.autoReply !== 'on' && ch.autoReply !== 'off') return bad('change.autoReply');
  if (applying && (typeof input.expectHash !== 'string' || !/^[a-f0-9]{16}$/.test(input.expectHash))) return bad('expectHash');
  return null;
}

const _ids = (list) => (list || []).map((c) => c.id).sort();
const _plain = (c) => ({ id: c.id, name: c.name || c.slackId || '' });

function registerPeopleHandlers(ctx, deps) {
  const d = deps || {};
  const handle = d.handle || require('./_safe').handle;
  const contactBook = d.contactBook || require('../services/contact-book');
  const store = d.store || require('../store');
  const now = d.now || (() => new Date().toISOString());

  const findContact = (id) => {
    const all = store.load('contacts', []);
    return (Array.isArray(all) ? all : []).find((c) => c && c.id === id) || null;
  };
  const audit = (contact, change, field) => {
    try {
      const log = store.load('slackIdentityChangeLog', []);
      const arr = Array.isArray(log) ? log : [];
      arr.unshift({ at: now(), slackId: contact.slackId || '', contactId: contact.id, change, field, source: 'people' });
      store.save('slackIdentityChangeLog', arr.slice(0, 500));
    } catch (_) { /* audit is best effort */ }
  };
  const without = (obj, key) => {
    const rest = Object.assign({}, obj || {});
    delete rest[key];
    return rest;
  };

  handle('contacts:accept-suggestion', async (_e, input) => {
    const v = _validate(input);
    if (v) return v;
    const c = findContact(input.id);
    if (!c) return { ok: false, code: 'NOT_FOUND' };
    const sug = c.suggestedChanges && c.suggestedChanges[input.field];
    if (!sug) return { ok: false, code: 'NO_SUGGESTION' };
    const applied = contactBook.upsert({ id: c.id, [input.field]: sug.value }, { operator: true, via: 'suggestion-accept' });
    if (!applied || !applied.ok) return { ok: false, code: 'WRITE_FAILED' };
    // The operator write removes the suggestion when the value changed; clear it either way.
    const now1 = findContact(input.id);
    if (now1 && now1.suggestedChanges && now1.suggestedChanges[input.field]) {
      contactBook.upsert({ id: c.id, suggestedChanges: without(now1.suggestedChanges, input.field) }, { operator: true, via: 'accept-suggestion' });
    }
    audit(c, 'suggestion-accepted', input.field);
    return { ok: true, contact: findContact(input.id) };
  });

  handle('contacts:dismiss-suggestion', async (_e, input) => {
    const v = _validate(input);
    if (v) return v;
    const c = findContact(input.id);
    if (!c) return { ok: false, code: 'NOT_FOUND' };
    if (!c.suggestedChanges || !c.suggestedChanges[input.field]) return { ok: false, code: 'NO_SUGGESTION' };
    const r = contactBook.upsert({ id: c.id, suggestedChanges: without(c.suggestedChanges, input.field) }, { operator: true, via: 'dismiss-suggestion' });
    if (!r || !r.ok) return { ok: false, code: 'WRITE_FAILED' };
    audit(c, 'suggestion-dismissed', input.field);
    return { ok: true, contact: findContact(input.id) };
  });

  // "Refresh from Slack" (DESIGN 12.3): metadata only, one pass at a time. Progress goes out on people:backfill-progress.
  let backfillRun = null;
  const backfill = d.backfill || require('../slack/contact-backfill');
  handle('people:backfill', async (_e, input) => {
    if (input !== undefined && input !== null) {
      if (!_isPlain(input)) return bad('input');
      for (const k of Object.keys(input)) if (k !== 'force') return bad(k);
      if (input.force !== undefined && typeof input.force !== 'boolean') return bad('force');
    }
    if (backfillRun) return { ok: false, code: 'BUSY' };
    backfillRun = backfill.backfillContacts({ force: !!(input && input.force) }, d.backfillDeps);
    try { return await backfillRun; } catch (_) { return { ok: false, code: 'BACKFILL_FAILED' }; } finally { backfillRun = null; }
  });
  handle('people:backfill-status', async () => {
    const s = store.load('slackBackfillState', null);
    return { ok: true, running: !!backfillRun, state: s && typeof s === 'object' ? s : null };
  });
  // Production only (no injected deps): one automatic pass shortly after startup, guarded by doneVersion.
  if (!deps) {
    const t = setTimeout(() => {
      backfill.autoRun().catch(() => { /* logged inside; never blocks startup */ });
    }, 45000);
    if (t && typeof t.unref === 'function') t.unref();
  }

  const loadAll = () => { const all = store.load('contacts', []); return Array.isArray(all) ? all : []; };
  const emitUpdated = (payload) => { try { if (typeof contactBook.notifyUpdated === 'function') contactBook.notifyUpdated(payload); } catch (_) { /* no window in tests */ } };

  // ── Role change (DESIGN 10.5) ──
  const planRole = (c, input) => {
    const pv = presets.previewRoleChange(c, input.role, { scope: input.scope });
    const merged = Object.assign({}, c, pv.patch);
    const conflicts = input.role === 'mcs' && !pv.blocked.length ? contactBook.mcsConflicts(merged, loadAll()) : [];
    const hash = presets.hashOf({ h: pv.hash, conflicts: _ids(conflicts) });
    return { pv, conflicts, hash };
  };

  handle('contacts:role-preview', async (_e, input) => {
    const v = _validateRoleInput(input, false);
    if (v) return v;
    const c = findContact(input.id);
    if (!c) return { ok: false, code: 'NOT_FOUND' };
    const p = planRole(c, input);
    return { ok: true, changes: p.pv.changes, blocked: p.pv.blocked, conflicts: p.conflicts, hash: p.hash, scopeText: scopeMod.describeScope(p.pv.patch) };
  });

  handle('contacts:role-apply', async (_e, input) => {
    const v = _validateRoleInput(input, true);
    if (v) return v;
    const c = findContact(input.id);
    if (!c) return { ok: false, code: 'NOT_FOUND' };
    const p = planRole(c, input);
    if (p.pv.blocked.length) return { ok: false, code: 'BLOCKED', blocked: p.pv.blocked };
    if (p.hash !== input.expectHash) return { ok: false, code: 'STALE_PREVIEW' };
    if (p.conflicts.length && !input.demoteConflicting) return { ok: false, code: 'MCS_SCOPE_OVERLAP', conflicts: p.conflicts };
    const demoted = [];
    for (const k of p.conflicts) {
      const other = findContact(k.id);
      if (!other) continue;
      const dem = presets.applyRolePreset(other, 'internal');
      const r = contactBook.upsert(Object.assign({ id: other.id }, dem.patch), { operator: true, via: 'role', noEmit: true });
      if (!r || !r.ok) return { ok: false, code: 'WRITE_FAILED', demoted };
      demoted.push(other.id);
    }
    const r = contactBook.upsert(Object.assign({ id: c.id }, p.pv.patch), { operator: true, via: 'role', noEmit: true });
    if (!r || !r.ok) return { ok: false, code: r && r.error === 'MCS_SCOPE_OVERLAP' ? 'MCS_SCOPE_OVERLAP' : 'WRITE_FAILED', conflicts: (r && r.conflicts) || [], demoted };
    emitUpdated({ role: c.id });
    return { ok: true, contact: findContact(c.id), coverMeCleared: !!r.coverMeCleared, demoted };
  });

  // ── Bulk edit (DESIGN 10.7) ──
  const bulkChanges = (c, patch, change) => {
    const out = presets.diffPatch(c, patch);
    if (patch.autoReply !== undefined && (c.autoReply === 'off' ? 'off' : 'on') !== patch.autoReply) out.push({ field: 'autoReply', from: c.autoReply === 'off' ? 'off' : 'on', to: patch.autoReply, widening: false });
    if (patch.enabled !== undefined && (c.enabled !== false) !== patch.enabled) out.push({ field: 'enabled', from: c.enabled !== false, to: patch.enabled, widening: patch.enabled === true });
    return out;
  };
  const planBulk = (ids, change) => {
    const all = loadAll();
    const items = [];
    const skipped = [];
    for (const id of Array.from(new Set(ids))) {
      const c = all.find((x) => x && x.id === id);
      if (!c) { skipped.push({ id, reason: 'NOT_FOUND' }); continue; }
      let patch = {};
      let blocked = null;
      if (change.role) {
        const r = presets.applyRolePreset(c, change.role, { scope: change.scope });
        if (r.blocked.length) blocked = r.blocked[0]; else patch = r.patch;
      } else if (change.scope) {
        const sc = { operators: scopeMod.normalizeList(change.scope.operators), domiciles: scopeMod.normalizeList(change.scope.domiciles) };
        if (!scopeMod.isComplete(sc)) blocked = presets.SCOPE_REQUIRED; else patch = { operators: sc.operators, domiciles: sc.domiciles, scopeVersion: 2 };
      }
      if (blocked) { skipped.push({ id, reason: blocked }); continue; }
      const role = patch.identityType || c.identityType;
      if (role === 'vendor' && ((change.lifecyclePermission && change.lifecyclePermission !== 'not_allowed')
        || (change.createWrPermission && change.createWrPermission !== 'not_allowed') || change.coverMe === true)) {
        skipped.push({ id, reason: 'VENDOR_LOCKED' }); continue;
      }
      for (const f of ['lifecyclePermission', 'createWrPermission', 'coverMe', 'autoReply', 'enabled']) if (change[f] !== undefined) patch[f] = change[f];
      if (patch.coverMe === true && !contactBook.coverAllowed(Object.assign({}, c, patch))) { skipped.push({ id, reason: 'COVER_NEEDS_ALL_SCOPE' }); continue; }
      const changes = bulkChanges(c, patch, change);
      if (!changes.length) { skipped.push({ id, reason: 'NO_CHANGE' }); continue; }
      items.push({ id, name: _plain(c).name, changes, patch, updatedAt: c.updatedAt || '' });
    }
    const hash = presets.hashOf({ change, items: items.map((i) => [i.id, i.updatedAt, i.changes]), skipped });
    return { items, skipped, hash };
  };

  handle('contacts:bulk-preview', async (_e, input) => {
    const v = _validateBulkInput(input, false);
    if (v) return v;
    const p = planBulk(input.ids, input.change);
    return { ok: true, items: p.items.map((i) => ({ id: i.id, name: i.name, changes: i.changes })), skipped: p.skipped, hash: p.hash };
  });

  handle('contacts:bulk-apply', async (_e, input) => {
    const v = _validateBulkInput(input, true);
    if (v) return v;
    const p = planBulk(input.ids, input.change);
    if (p.hash !== input.expectHash) return { ok: false, code: 'STALE_PREVIEW' };
    const applied = [];
    const failed = [];
    for (const it of p.items) {
      const r = contactBook.upsert(Object.assign({ id: it.id }, it.patch), { operator: true, via: 'bulk', noEmit: true });
      if (r && r.ok) applied.push(it.id); else failed.push({ id: it.id, error: (r && r.error) || 'WRITE_FAILED' });
    }
    emitUpdated({ bulk: true, count: applied.length });
    return { ok: true, applied: applied.length, failed, skipped: p.skipped };
  });

  // ── Merged history (DESIGN 10.8) ──
  handle('people:history', async (_e, input) => {
    if (input !== undefined && input !== null) {
      if (!_isPlain(input)) return bad('input');
      for (const k of Object.keys(input)) if (k !== 'contactId' && k !== 'limit') return bad(k);
      if (input.contactId !== undefined && (typeof input.contactId !== 'string' || !ID_RE.test(input.contactId))) return bad('contactId');
      if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500)) return bad('limit');
    }
    const o = input || {};
    const c = o.contactId ? findContact(o.contactId) : null;
    const entries = contactAudit.mergeHistory(store.load(contactAudit.AUDIT_KEY, []), store.load(contactAudit.IDENTITY_LOG_KEY, []),
      { contactId: o.contactId, slackId: c ? c.slackId : '', limit: o.limit || 100 });
    return { ok: true, entries };
  });

  // ── Overview: who can do what (DESIGN 10.9) ──
  handle('people:overview', async () => {
    const sp = require('../orcha/fas/sender-profiles');
    const roles = {};
    for (const r of presets.ROLES.concat(['unknown'])) {
      roles[r] = { total: 0, lifecycle: { not_allowed: 0, may_request: 0, trusted_autonomous: 0 }, createWr: { not_allowed: 0, may_request: 0, trusted_autonomous: 0 },
        coverOn: 0, autoReplyOff: 0, scopeAll: 0, scopeLimited: 0, disabled: 0, primaryForTickets: 0 };
    }
    for (const c of loadAll()) {
      if (!c || !c.slackId) continue;
      const p = sp.profileFromContact(c);
      const row = roles[roles[p.type] ? p.type : 'unknown'];
      row.total++;
      row.lifecycle[p.lifecyclePermission]++;
      row.createWr[p.createWrPermission]++;
      if (p.coverMe) row.coverOn++;
      if (p.autoReply === 'off') row.autoReplyOff++;
      if (p.enabled === false) row.disabled++;
      if (c.primaryForTickets === true) row.primaryForTickets++;
      const allScope = p.scopeVersion === 2 ? scopeMod.isAllAll(p) : (p.operators.includes('*') || p.domiciles.includes('*'));
      if (allScope) row.scopeAll++; else row.scopeLimited++;
    }
    return { ok: true, roles };
  });

  // ── Per-contact auto-reply: "Needs reply" count and "Mark handled" (DESIGN 10.6) ──
  handle('people:needs-reply', async () => {
    const off = require('../orcha/fas/auto-reply-off');
    const logs = [store.load(off.DM_LOG_KEY, []), store.load(off.CHANNEL_LOG_KEY, [])];
    const counts = {};
    for (const c of loadAll()) {
      if (!c || !c.slackId) continue;
      const n = off.needsReplyCount(c, logs);
      if (n > 0) counts[c.id] = n;
    }
    return { ok: true, counts };
  });

  handle('people:mark-handled', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    for (const k of Object.keys(input)) if (k !== 'contactId') return bad(k);
    if (typeof input.contactId !== 'string' || !ID_RE.test(input.contactId)) return bad('contactId');
    const c = findContact(input.contactId);
    if (!c) return { ok: false, code: 'NOT_FOUND' };
    const off = require('../orcha/fas/auto-reply-off');
    const ts = off.slackTsNow(Date.parse(now()));
    // 'reply-seen' is the owning writer of lastManualReplyAt; this is an operator click, so it is audited here.
    const r = contactBook.upsert({ id: c.id, lastManualReplyAt: ts }, { operator: true, via: 'reply-seen' });
    if (!r || !r.ok) return { ok: false, code: 'WRITE_FAILED' };
    contactAudit.appendAudit(store, [{ at: now(), actor: 'operator', via: 'mark-handled', contactId: c.id, slackId: c.slackId || '', field: 'lastManualReplyAt', from: String(c.lastManualReplyAt || ''), to: ts }]);
    return { ok: true, contact: findContact(c.id) };
  });

  // ── New inbox (DESIGN 13): role suggestions for unclassified contacts. Read only, nothing is written. ──
  handle('people:suggestions', async () => {
    const suggest = d.suggestRole || require('../slack/role-suggestion').suggestRole;
    const tc = store.load('slackTeamCache', {});
    const mappings = store.load('slackIdentityMappings', {});
    const sctx = { ownTeamId: (tc && tc.ownTeamId) || '', mappings: _isPlain(mappings) ? mappings : {}, fleetOperators: [], fleetDomiciles: [], mentions: { operators: [], domiciles: [] } };
    const suggestions = {};
    for (const c of loadAll()) {
      if (!c || !c.slackId || c.archived || c.hidden) continue;
      if (c.identityType && c.identityType !== 'unknown') continue;
      const s = suggest(c, sctx);
      if (!s) continue;
      if (c.roleSuggestionDismissed && c.roleSuggestionDismissed.role === s.role) continue;
      suggestions[c.id] = s;
    }
    return { ok: true, suggestions };
  });

  // "Not now": remembers the dismissed suggestion so it is not shown again (system field, owner via 'dismiss-suggestion').
  handle('people:dismiss-role-suggestion', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    for (const k of Object.keys(input)) if (k !== 'id' && k !== 'role') return bad(k);
    if (typeof input.id !== 'string' || !ID_RE.test(input.id)) return bad('id');
    if (typeof input.role !== 'string' || !/^[a-z]{2,16}$/.test(input.role)) return bad('role');
    const c = findContact(input.id);
    if (!c) return { ok: false, code: 'NOT_FOUND' };
    const r = contactBook.upsert({ id: c.id, roleSuggestionDismissed: { role: input.role, at: now() } }, { operator: true, via: 'dismiss-suggestion' });
    if (!r || !r.ok) return { ok: false, code: 'WRITE_FAILED' };
    return { ok: true };
  });

  // Read-only result of the one-time Contact Book move, for the gear panel's "One-time move" box (DESIGN 21.1).
  handle('people:migration-status', async () => {
    const st = store.load('contactsMigrationState', {});
    const out = {};
    for (const k of ['legacyProfiles', 'manualLocks', 'vendorWipe']) {
      const s = _isPlain(st) && _isPlain(st[k]) ? st[k] : null;
      out[k] = { done: !!(s && s.done), at: s && typeof s.at === 'string' ? s.at : '' };
      if (k === 'legacyProfiles' && s && _isPlain(s.result)) out[k].result = { merged: Number(s.result.merged) || 0, created: Number(s.result.created) || 0 };
    }
    return { ok: true, steps: out };
  });

  handle('contacts:unlock', async (_e, input) => {
    const v = _validate(input);
    if (v) return v;
    const c = findContact(input.id);
    if (!c) return { ok: false, code: 'NOT_FOUND' };
    if (!locks.isManual(c, input.field)) return { ok: false, code: 'NOT_LOCKED' };
    const r = contactBook.upsert({ id: c.id, locks: without(c.locks, input.field) }, { operator: true, via: 'unlock' });
    if (!r || !r.ok) return { ok: false, code: 'WRITE_FAILED' };
    audit(c, 'unlocked', input.field);
    return { ok: true, contact: findContact(input.id) };
  });
}

module.exports = { registerPeopleHandlers };
