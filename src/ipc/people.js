'use strict';
/**
 * ipc/people.js — People tab handlers for manual locks and suggested changes (DESIGN 24.2).
 *
 *   contacts:accept-suggestion {id, field}   apply the suggested value as an operator write (locks it)
 *   contacts:dismiss-suggestion {id, field}  drop the suggestion
 *   contacts:unlock {id, field}              "Let the app update this again"
 *
 * Every handler validates its input, rejects extra keys, returns {ok:false, code} instead of throwing,
 * writes through the one contact-book service, and appends an audit entry (no field values in logs).
 */

const locks = require('../services/contact-locks');

const bad = (field) => ({ ok: false, code: 'INVALID_INPUT', field });
const _isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function _validate(input) {
  if (!_isPlain(input)) return bad('input');
  for (const k of Object.keys(input)) if (k !== 'id' && k !== 'field') return bad(k);
  if (typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.id)) return bad('id');
  if (typeof input.field !== 'string' || !locks.LOCKABLE.includes(input.field)) return bad('field');
  return null;
}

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
