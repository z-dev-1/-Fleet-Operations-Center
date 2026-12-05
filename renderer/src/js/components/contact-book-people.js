/**
 * contact-book-people.js: the People tab (DESIGN 11.3). HTML comes from contact-book-people-logic.js. This file owns
 * state and IPC and registers ONE delegated click and ONE change listener on its root. Every write is an operator
 * write through the existing IPC (contacts:update, role preview/apply, bulk preview/apply); the app never assigns a
 * role or a permission by itself from here.
 */
import * as P from './contact-book-people-logic.js';

// Controls that fire a `change` event: the click listener ignores them so one gesture is handled once.
const CHANGE_ACTIONS = new Set(['select', 'draft', 'draft-text', 'draft-bool', 'draft-comm', 'scope-add', 'scope-all', 'search', 'ack-trusted']);
const DRAFT_KEYS = ['name', 'lifecyclePermission', 'createWrPermission', 'coverMe', 'phone', 'primaryForTickets', 'communicationPreferences', 'enabled', 'autoReply', 'operators', 'domiciles'];

export function createPeopleView(root, deps) {
  const d = deps || {};
  const api = d.api || {};
  const s = {
    contacts: [], chip: 'new', query: '', selected: new Set(), suggestions: {}, needsReply: {}, avatars: {}, detailId: '', draft: {}, history: [],
    advanced: false, trustedAck: false, rolePreview: null, bulk: null, overviewOn: false, overview: null, notice: '', pendingRole: null,
  };
  const toast = (m) => { if (d.toast && typeof d.toast.show === 'function') d.toast.show('warn', m); };
  const call = async (fn) => { try { return await fn(); } catch (_e) { return { ok: false, code: 'IPC_ERROR' }; } };
  const fail = (what, r) => { s.notice = what + ' failed (' + ((r && (r.code || r.error)) || 'error') + ')'; toast(s.notice); };

  function render() { root.innerHTML = P.peopleHtml(s); }

  async function loadAvatars() {
    if (!api.avatars || typeof api.avatars.getMany !== 'function') return;
    const ids = Array.from(new Set(s.contacts.filter((c) => c.slackId && /^[A-Za-z0-9]{1,32}$/.test(c.slackId)).map((c) => c.slackId))).slice(0, 200);
    if (!ids.length) return;
    const have = {};
    for (const id of ids) if (s.avatars[id] && s.avatars[id].hash) have[id] = s.avatars[id].hash;
    const r = await call(() => api.avatars.getMany({ ids, size: 72, have }));
    if (r && r.ok !== false && r.avatars) for (const [id, v] of Object.entries(r.avatars)) s.avatars[id] = v;
  }

  async function load() {
    const all = await call(() => api.contacts.getAll());
    s.contacts = Array.isArray(all) ? all.filter(P.isPerson) : [];
    const [sg, nr] = await Promise.all([call(() => api.people.suggestions()), call(() => api.people.needsReply())]);
    s.suggestions = sg && sg.ok !== false && sg.suggestions ? sg.suggestions : {};
    s.needsReply = nr && nr.ok !== false && nr.counts ? nr.counts : {};
    await loadAvatars();
    render();
  }

  const byId = (id) => s.contacts.find((c) => c.id === id) || null;
  const idOf = (el) => { const r = el && typeof el.closest === 'function' ? el.closest('[data-id]') : null; return r ? r.dataset.id : ''; };

  async function write(id, patch, what) {
    const r = await call(() => api.contacts.update(Object.assign({ id }, patch)));
    if (!r || r.ok === false) { fail(what || 'Save', r); render(); return false; }
    s.notice = '';
    await load();
    return true;
  }

  async function openDetail(id) {
    s.detailId = id; s.draft = {}; s.rolePreview = null; s.advanced = false; s.trustedAck = false; s.history = [];
    render();
    const h = await call(() => api.people.history({ contactId: id, limit: 10 }));
    if (s.detailId === id && h && h.ok !== false) { s.history = h.entries || []; render(); }
  }

  function _draft(field, value) { s.draft[field] = value; }

  async function confirmRole(id, role) {
    const pv = await call(() => api.people.rolePreview({ id, role }));
    if (!pv || pv.ok === false) { fail('Role preview', pv); render(); return; }
    s.pendingRole = { id, role, hash: pv.hash };
    if (pv.blocked && pv.blocked.length) {
      // Carrier / vendor need a scope first: open the detail panel with the preview so the operator sets it.
      s.detailId = id; s.rolePreview = pv; render(); return;
    }
    if ((pv.conflicts && pv.conflicts.length) || (pv.changes || []).some((c) => c.widening)) {
      s.detailId = id; s.rolePreview = pv; render(); return;
    }
    await applyRole(false);
  }

  async function applyRole(demote) {
    const p = s.pendingRole;
    if (!p) return;
    const r = await call(() => api.people.roleApply(Object.assign({ id: p.id, role: p.role, expectHash: p.hash }, demote ? { demoteConflicting: true } : {})));
    if (!r || r.ok === false) { fail('Role change', r); render(); return; }
    s.pendingRole = null; s.rolePreview = null; s.notice = '';
    await load();
  }

  async function previewBulk() {
    const b = s.bulk;
    if (!b || !Object.keys(b.change).length) { b.preview = null; render(); return; }
    b.preview = await call(() => api.people.bulkPreview({ ids: b.ids, change: b.change }));
    render();
  }

  async function onClick(e) {
    const el = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-action]') : null;
    if (!el) return;
    const ds = el.dataset || {};
    if (CHANGE_ACTIONS.has(ds.action)) return;
    const id = idOf(el);
    const c = byId(id);
    switch (ds.action) {
      case 'chip': s.chip = ds.key; s.detailId = ''; render(); break;
      case 'open': await openDetail(id); break;
      case 'close': s.detailId = ''; s.draft = {}; s.rolePreview = null; render(); break;
      case 'confirm-role': await confirmRole(id, ds.role); break;
      case 'hide': await write(id, { hidden: true }, 'Hide'); break;
      case 'archive': await write(id, { archived: true, enabled: false }, 'Archive'); break;
      case 'not-now': {
        const r = await call(() => api.people.dismissRoleSuggestion({ id, role: ds.role && ds.role !== 'none' ? ds.role : 'none' }));
        if (!r || r.ok === false) fail('Not now', r); else await load();
        break;
      }
      case 'autoreply': await write(id, { autoReply: ds.value === 'off' ? 'off' : 'on' }, 'Auto-reply'); break;
      case 'slack-msg': if (c && typeof d.onMessage === 'function') d.onMessage(c); break;
      case 'email-contact': if (c && typeof d.onEmail === 'function') d.onEmail(c); break;
      case 'mark-handled': {
        const r = await call(() => api.people.markHandled({ contactId: id }));
        if (!r || r.ok === false) fail('Mark handled', r); else await load();
        break;
      }
      case 'role': if (c) await confirmRole(id, ds.role); break;
      case 'role-apply': await applyRole(ds.demote === '1'); break;
      case 'draft-autoreply': _draft('autoReply', ds.value === 'off' ? 'off' : 'on'); render(); break;
      case 'use-slack-phone': if (c && c.slackPhone) { _draft('phone', c.slackPhone); render(); } break;
      case 'advanced': s.advanced = !s.advanced; render(); break;
      case 'scope-remove': {
        const cur = (s.draft[ds.kind] || (c && c[ds.kind]) || []).filter((v) => v !== ds.value);
        _draft(ds.kind, cur); render(); break;
      }
      case 'unlock': {
        const r = await call(() => api.people.unlock({ id, field: ds.field }));
        if (!r || r.ok === false) fail('Unlock', r); else await load();
        break;
      }
      case 'accept-suggestion': case 'dismiss-suggestion': {
        const fn = ds.action === 'accept-suggestion' ? api.people.acceptSuggestion : api.people.dismissSuggestion;
        const r = await call(() => fn({ id, field: ds.field }));
        if (!r || r.ok === false) fail('Suggestion', r); else await load();
        break;
      }
      case 'save': {
        if (!c) break;
        const patch = {};
        for (const k of DRAFT_KEYS) if (Object.prototype.hasOwnProperty.call(s.draft, k)) patch[k] = s.draft[k];
        // A contact always keeps a name: a cleared name box is ignored, a typed one is trimmed.
        if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
          const nm = String(patch.name || '').trim();
          if (!nm || nm === c.name) delete patch.name; else patch.name = nm.slice(0, 120);
        }
        if (!Object.keys(patch).length) { s.detailId = ''; render(); break; }
        if (await write(id, patch, 'Save')) { s.detailId = ''; s.draft = {}; render(); }
        break;
      }
      case 'overview-toggle':
        s.overviewOn = !s.overviewOn;
        if (s.overviewOn) s.overview = await call(() => api.people.overview());
        render(); break;
      case 'backfill': {
        const r = await call(() => api.people.backfill({}));
        if (!r || r.ok === false) fail('Refresh from Slack', r); else { s.notice = 'Slack profiles refreshed'; await load(); }
        break;
      }
      case 'bulk-open': s.bulk = { ids: Array.from(s.selected), change: {}, preview: null }; render(); break;
      case 'bulk-clear': s.selected.clear(); s.bulk = null; render(); break;
      case 'bulk-cancel': s.bulk = null; render(); break;
      case 'bulk-set': {
        if (!s.bulk) break;
        if (s.bulk.change[ds.field] === ds.value) delete s.bulk.change[ds.field]; else s.bulk.change[ds.field] = ds.value;
        await previewBulk(); break;
      }
      case 'bulk-apply': {
        const b = s.bulk;
        if (!b || !b.preview || b.preview.ok === false) break;
        const r = await call(() => api.people.bulkApply({ ids: b.ids, change: b.change, expectHash: b.preview.hash }));
        if (!r || r.ok === false) { fail('Bulk edit', r); if (r && r.code === 'STALE_PREVIEW') await previewBulk(); break; }
        s.bulk = null; s.selected.clear(); s.notice = r.applied + ' updated';
        await load(); break;
      }
      default: break;
    }
  }

  async function onChange(e) {
    const t = e && e.target;
    const ds = t && t.dataset ? t.dataset : {};
    switch (ds.action) {
      case 'search': s.query = String(t.value || ''); render(); break;
      case 'select': {
        const id = idOf(t);
        if (!id) break;
        if (t.checked) s.selected.add(id); else s.selected.delete(id);
        render(); break;
      }
      case 'draft':
        // Trusted needs the Advanced confirmation, and a vendor can never hold a permission above not_allowed.
        if (ds.value === 'trusted_autonomous' && !s.trustedAck) break;
        if (P.roleOf(byId(s.detailId)) === 'vendor' && ds.value !== 'not_allowed') break;
        _draft(ds.field, ds.value); render(); break;
      case 'draft-text': _draft(ds.field, String(t.value || '').trim()); break;
      case 'draft-bool': _draft(ds.field, !!t.checked); render(); break;
      case 'draft-comm': {
        const c = byId(s.detailId);
        const cur = Object.assign({ slack: true, email: false }, (c && c.communicationPreferences) || {}, s.draft.communicationPreferences || {});
        cur[ds.field] = !!t.checked; _draft('communicationPreferences', cur); render(); break;
      }
      case 'ack-trusted': s.trustedAck = !!t.checked; render(); break;
      case 'scope-add': {
        const v = String(t.value || '').trim().toUpperCase();
        if (!v || !/^[A-Z0-9_-]{1,16}$/.test(v)) break;
        const c = byId(s.detailId);
        const cur = (s.draft[ds.kind] || (c && c[ds.kind]) || []).filter((x) => x !== '*');
        if (!cur.includes(v)) cur.push(v);
        _draft(ds.kind, cur); render(); break;
      }
      case 'scope-all': {
        const c = byId(s.detailId);
        _draft(ds.kind, t.checked ? ['*'] : []);
        if (!c) break;
        render(); break;
      }
      default: break;
    }
  }

  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  return { root, state: s, activate: load, render, onClick, onChange };
}
