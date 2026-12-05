/**
 * contact-book-gear.js: the Contact Book gear drawer and the header auto-reply control (DESIGN 21).
 * Controls moved here from Settings keep their storage keys and IPC calls:
 *   slackBridge.getDMAutoReplyConfig / saveDMAutoReplyConfig / getDMReplyLog, fasGetConfig / fasSaveConfig,
 *   fasGetIdentityMappings / fasSaveIdentityMappings, the autopilot set-config save, dealers get/save settings.
 * Every DM auto-reply save is read-modify-write: it loads the current config, changes only `enabled`, and passes
 * the loaded `threads` object back untouched. Header and drawer stay in sync through the `cb:autoreply-changed`
 * bus event, dispatched after each successful save.
 */
import * as G from './contact-book-gear-logic.js';
import { actionModeRows, saveErrorText } from '../views/autopilot-logic.js';

export const AUTOREPLY_EVENT = 'cb:autoreply-changed';
const TICKET_ACTION = 'mcsBuddyEscalation';

/**
 * wireDmAutoReply(root, deps) -> controller. deps: { slackBridge, contacts, bus, onChange, listen }.
 * With listen !== false it registers one click and one change listener on `root` (the header); the gear drawer
 * passes listen:false and forwards its own single listener to handleClick / handleChange.
 */
export function wireDmAutoReply(root, deps) {
  const d = deps || {};
  const sb = d.slackBridge || {};
  const st = { config: { enabled: false, threads: {} }, replyLog: [], mode: 'approval', retire: true, off: [], status: '' };
  const call = async (fn) => { try { return await fn(); } catch (e) { return { ok: false, error: e && e.message ? e.message : 'error' }; } };
  const changed = () => { if (typeof d.onChange === 'function') d.onChange(st); };
  const announce = () => { if (d.bus && typeof d.bus.emit === 'function') d.bus.emit(AUTOREPLY_EVENT, { from: d.name || 'cb' }); };

  async function load() {
    const [cfg, log, fas, all] = await Promise.all([
      call(() => sb.getDMAutoReplyConfig()),
      call(() => (typeof sb.getDMReplyLog === 'function' ? sb.getDMReplyLog(200) : [])),
      call(() => (typeof sb.fasGetConfig === 'function' ? sb.fasGetConfig() : {})),
      call(() => (d.contacts && typeof d.contacts.getAll === 'function' ? d.contacts.getAll() : [])),
    ]);
    if (cfg && cfg.ok !== false && typeof cfg === 'object') st.config = cfg;
    st.replyLog = Array.isArray(log) ? log : [];
    if (fas && fas.ok !== false) { st.mode = fas.mode || 'approval'; st.retire = fas.retireLegacyReasoning !== false; }
    st.off = (Array.isArray(all) ? all : []).filter((c) => c && c.type === 'slack' && c.autoReply === 'off').map((c) => ({ id: c.id, name: c.name || c.slackId || '' }));
    changed();
    return st;
  }

  async function setEnabled(enabled) {
    // Read-modify-write: reload the stored config so `threads` written by the poller since the last load survives.
    const cur = await call(() => sb.getDMAutoReplyConfig());
    const base = cur && cur.ok !== false && typeof cur === 'object' ? cur : st.config;
    const updated = Object.assign({}, base, { enabled: !!enabled });
    const r = await call(() => sb.saveDMAutoReplyConfig(updated));
    if (r && r.ok === false) { st.status = 'Save failed: ' + (r.error || r.code || 'error'); changed(); return false; }
    st.config = updated; st.status = 'Saved';
    announce(); changed();
    return true;
  }
  async function setMode(mode) {
    const r = await call(() => sb.fasSaveConfig({ mode }));
    if (r && r.ok === false) { st.status = 'Save failed: ' + (r.error || r.code || 'error'); changed(); return false; }
    st.mode = mode; announce(); changed();
    return true;
  }
  async function setRetire(on) {
    const r = await call(() => sb.fasSaveConfig({ retireLegacyReasoning: !!on }));
    if (r && r.ok === false) { st.status = 'Save failed: ' + (r.error || r.code || 'error'); changed(); return false; }
    st.retire = !!on; changed();
    return true;
  }
  async function reEnable(id) {
    const r = await call(() => d.contacts.update({ id, autoReply: 'on' }));
    if (r && r.ok === false) { st.status = 'Could not re-enable (' + (r.error || r.code || 'error') + ')'; changed(); return false; }
    await load(); announce();
    return true;
  }

  async function handleClick(e) {
    const el = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-action]') : null;
    if (!el) return false;
    const a = el.dataset.action;
    if (a === 'hdr-toggle') { await setEnabled(!st.config.enabled); return true; }
    if (a === 'reenable') { const row = el.closest('[data-id]'); if (row) await reEnable(row.dataset.id); return true; }
    return false;
  }
  async function handleChange(e) {
    const t = e && e.target;
    const a = t && t.dataset ? t.dataset.action : '';
    if (a === 'dm-enabled') { await setEnabled(!!t.checked); return true; }
    if (a === 'hdr-mode' || a === 'ar-mode') { await setMode(String(t.value || 'approval')); return true; }
    if (a === 'retire-legacy') { await setRetire(!!t.checked); return true; }
    return false;
  }

  if (d.listen !== false && root && typeof root.addEventListener === 'function') {
    root.addEventListener('click', handleClick);
    root.addEventListener('change', handleChange);
  }
  if (d.bus && typeof d.bus.on === 'function') d.bus.on(AUTOREPLY_EVENT, (p) => { if (!p || p.from !== (d.name || 'cb')) load(); });
  return { state: st, load, setEnabled, setMode, setRetire, reEnable, handleClick, handleChange };
}

/** The compact header control: "Auto-reply [On] [Approval] 3 people off". */
export function createHeaderControl(root, deps) {
  const ctl = wireDmAutoReply(root, Object.assign({}, deps, { name: 'header', onChange: (st) => { root.innerHTML = G.headerHtml({ enabled: st.config.enabled, mode: st.mode, off: st.off.length }); } }));
  return Object.assign({ root }, ctl, { activate: ctl.load });
}

export function createGearView(root, deps) {
  const d = deps || {};
  const g = { ticketRow: null, pickSettings: null, orphans: [], ticketErr: '', pickErr: '', mappings: {}, log: [], move: null, notice: '', now: Date.now() };
  const call = async (fn) => { try { return await fn(); } catch (_e) { return { ok: false, code: 'IPC_ERROR' }; } };
  const dm = wireDmAutoReply(root, Object.assign({}, d, { name: 'gear', listen: false, onChange: () => render() }));

  function render() {
    const st = dm.state;
    g.now = Date.now();
    root.innerHTML = G.gearHtml(Object.assign({}, g, { dmConfig: st.config, replyLog: st.replyLog, mode: st.mode, retire: st.retire, offPeople: st.off, dmStatus: st.status }));
  }

  async function load() {
    const [status, ps, flags, maps, hist, move] = await Promise.all([
      call(() => d.autopilot.status()), call(() => d.dealers.getSettings()), call(() => d.dealers.getFlags()),
      call(() => d.slackBridge.fasGetIdentityMappings()), call(() => d.people.history({ limit: 60 })), call(() => d.people.migrationStatus()),
      dm.load(),
    ]);
    g.ticketRow = status && status.ok !== false ? (actionModeRows(status).find((r) => r.action === TICKET_ACTION) || null) : null;
    g.pickSettings = ps && ps.ok !== false ? ps.settings : null;
    g.orphans = flags && flags.ok !== false && Array.isArray(flags.orphans) ? flags.orphans : [];
    g.mappings = maps && maps.ok !== false ? maps : {};
    g.log = hist && hist.ok !== false ? (hist.entries || []) : [];
    g.move = move;
    render();
  }

  async function onClick(e) {
    if (await dm.handleClick(e)) return;
    const el = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-action]') : null;
    if (!el) return;
    const ds = el.dataset;
    if (ds.action === 'gear-close') { if (typeof d.onClose === 'function') d.onClose(); return; }
    if (ds.action === 'ticket-mode') {
      const r = await call(() => d.autopilot.setConfig({ followUp: { actions: { [TICKET_ACTION]: { mode: ds.mode } } } }));
      g.ticketErr = r && r.ok === false ? saveErrorText(r) : '';
      await load(); return;
    }
    if (ds.action === 'map-save') {
      // An untouched textarea keeps the stored mapping; only an edited one is re-parsed (never wipes by accident).
      const draft = g.mapDraft || {};
      const carrierDomains = draft.carrier !== undefined ? G.parseMapLines(draft.carrier) : (g.mappings.carrierDomains || {});
      const vendorDomains = draft.vendor !== undefined ? G.parseMapLines(draft.vendor) : (g.mappings.vendorDomains || {});
      // scacByDomain mirrors the carrier mapping (domain -> [SCAC]) for the resolver, as the Settings box did.
      const scacByDomain = {};
      for (const [dom, scac] of Object.entries(carrierDomains)) scacByDomain[dom] = [scac];
      const r = await call(() => d.slackBridge.fasSaveIdentityMappings({ carrierDomains, vendorDomains, scacByDomain }));
      g.notice = r && r.ok === false ? 'Could not save the mappings' : 'Identity mappings saved';
      g.mapDraft = null;
      await load();
    }
  }

  async function onChange(e) {
    if (await dm.handleChange(e)) return;
    const t = e && e.target;
    const ds = t && t.dataset ? t.dataset : {};
    if (ds.action === 'pick-setting') {
      const n = Number(t.value);
      if (!Number.isFinite(n)) { g.pickErr = 'Enter a number.'; render(); return; }
      const r = await call(() => d.dealers.saveSettings({ [ds.key]: n }));
      g.pickErr = r && r.ok === false ? 'Not saved (' + (r.code || 'error') + ')' : '';
      await load();
    } else if (ds.action === 'map-text') {
      g.mapDraft = Object.assign({}, g.mapDraft, { [ds.kind]: String(t.value || '') });
    }
  }

  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  return { root, state: g, dm, activate: load, render, onClick, onChange };
}
