/**
 * contact-book-sites.js: the Sites tab (DESIGN 11.2). One delegated click and one change listener on the root.
 * Domicile fields stay exactly as stored and are saved through the existing contacts add / update calls.
 */
import * as S from './contact-book-sites-logic.js';

export function createSitesView(root, deps) {
  const d = deps || {};
  const data = { model: null, query: '', editing: '', editContact: null, error: '' };

  const toast = (m) => { if (d.toast && typeof d.toast.show === 'function') d.toast.show('warn', m); };
  const call = async (fn) => { try { return await fn(); } catch (_e) { return { ok: false, code: 'IPC_ERROR' }; } };

  function render() {
    root.innerHTML = S.sitesHtml(data.model, { query: data.query, editing: data.editing, editContact: data.editContact, now: Date.now() });
  }

  async function activate() {
    data.model = await call(() => d.api.sites());
    render();
  }

  async function _findContact(id) {
    if (!id) return null;
    const all = await call(() => d.api.getContacts());
    return Array.isArray(all) ? (all.find((c) => c && c.id === id) || null) : null;
  }

  function _readForm(form) {
    const out = {};
    for (const k of ['street', 'city', 'state', 'zip', 'gateCode', 'keyLocation']) {
      const el = typeof form.querySelector === 'function' ? form.querySelector('[data-field="' + k + '"]') : null;
      out[k] = el ? String(el.value || '').trim() : '';
    }
    return out;
  }

  async function onClick(e) {
    const el = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-action]') : null;
    if (!el) return;
    const card = el.closest('[data-code]');
    const code = card ? card.dataset.code : '';
    switch (el.dataset.action) {
      case 'find-dealers': if (code && typeof d.onFindDealers === 'function') d.onFindDealers(code); break;
      case 'add-site': data.editing = code; data.editContact = null; render(); break;
      case 'edit-site': {
        data.editContact = await _findContact(card && card.dataset.id);
        data.editing = code; render(); break;
      }
      case 'cancel-site': data.editing = ''; data.editContact = null; render(); break;
      case 'save-site': {
        const form = el.closest('.cbs-form');
        const fields = form ? (typeof d.readForm === 'function' ? d.readForm(form) : _readForm(form)) : {};
        const r = data.editContact
          ? await call(() => d.api.updateContact(Object.assign({}, data.editContact, fields)))
          : await call(() => d.api.addContact(Object.assign({ type: 'domicile', name: data.editing }, fields)));
        if (r && r.ok === false) { toast('Could not save the site (' + (r.code || r.error || 'error') + ')'); break; }
        data.editing = ''; data.editContact = null;
        await activate(); break;
      }
      default: break;
    }
  }

  function onChange(e) {
    const t = e && e.target;
    if (t && t.dataset && t.dataset.action === 'site-search') { data.query = String(t.value || ''); render(); }
  }

  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  return { root, data, activate, render, onClick, onChange };
}
