/**
 * contact-book-dealers.js: the Dealers tab (DESIGN 11.1). HTML comes from contact-book-dealers-logic.js;
 * this file owns state, IPC calls (through the injected dealer client) and ONE delegated click / change /
 * input listener on the view root. Leaflet loads lazily; without it (or without tiles) the map pane says so
 * and everything else keeps working. The ticket button only previews; sending stays on the Autopilot card.
 */
import * as L from './contact-book-dealers-logic.js';

export function createDealersView(root, deps) {
  const d = deps || {};
  const api = d.api;
  const state = L.defaultState();
  const data = { meta: null, units: [], sites: [], flags: {}, result: null, pick: null, ticket: null, followupId: '', overrideKey: '', busy: false, error: '' };
  let map = null;
  let seq = 0;
  let loaded = false;

  const call = async (fn) => { try { return await fn(); } catch (_e) { return { ok: false, code: 'IPC_ERROR' }; } };
  const toast = (msg) => { if (d.toast && typeof d.toast.show === 'function') d.toast.show('warn', msg); };

  function ctx() {
    const r = data.result;
    return {
      mode: state.mode, unitId: state.mode === 'unit' ? state.unitId : '', show: state.show, selectedKey: state.selectedKey,
      autoPickKey: data.pick && data.pick.status === 'picked' && data.pick.dealer ? data.pick.dealer.key : '',
      overrideKey: data.overrideKey || (r && r.override && r.override.key) || '',
      stored: !!data.followupId, approveNote: !!(data.ticket && data.ticket.ok !== false && !data.ticket.transient && data.ticket.mode === 'approve'),
    };
  }

  function render() {
    const c = ctx();
    const rail = L.leftRailHtml(state, data.units, data.sites, L.flagSummaryText(data.flags));
    const pick = state.mode === 'unit' && state.unitId ? L.pickBoxHtml(data.pick, c) : '';
    const ticket = data.ticket ? L.ticketPreviewHtml(data.ticket) : '';
    const results = data.busy ? '<div class="cbd-empty">Searching\u2026</div>' : (data.error ? '<div class="cbd-empty">' + L.esc(data.error) + '</div>' : L.resultsHtml(data.result, c));
    root.innerHTML = L.shellHtml({ live: L.liveLine(data.meta), rail, pick, ticket, results, map: '' });
    _mountMap();
  }

  async function _mountMap() {
    if (map && typeof map.remove === 'function') { try { map.remove(); } catch (_e) { /* already gone */ } }
    map = null;
    const el = typeof d.mapEl === 'function' ? d.mapEl() : (typeof root.querySelector === 'function' ? root.querySelector('#cbd-map') : null);
    if (!el) return;
    const result = data.result;
    if (!result || !result.ok || !result.origin || !result.origin.geo) { el.innerHTML = ''; return; }
    let Lf = null;
    try { Lf = typeof d.loadLeaflet === 'function' ? await d.loadLeaflet() : null; } catch (_e) { Lf = null; }
    if (!Lf || typeof Lf.map !== 'function') { el.innerHTML = L.mapFallbackHtml(); return; }
    try {
      const m = Lf.map(el).setView(result.origin.geo, 9);
      const tiles = Lf.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '\u00a9 OpenStreetMap' });
      if (tiles && typeof tiles.on === 'function') tiles.on('tileerror', () => { /* tiles are optional */ });
      tiles.addTo(m);
      const c = ctx();
      Lf.circleMarker(result.origin.geo, { radius: 7, color: '#fff', fillColor: '#f0883e', fillOpacity: 1 }).addTo(m);
      Lf.circle(result.origin.geo, { radius: state.radiusMi * 1609.34, color: '#58a6ff', weight: 1, fill: false }).addTo(m);
      for (const p of L.mapPins(result.dealers, c)) {
        const mk = Lf.circleMarker([p.lat, p.lng], { radius: 8, color: '#0d1117', weight: 1, fillColor: L.PIN_COLOR[p.kind], fillOpacity: 0.95 }).addTo(m);
        mk.on('click', () => { state.selectedKey = p.key; render(); });
        if (p.kind === 'autopick') Lf.polyline([result.origin.geo, [p.lat, p.lng]], { color: '#8957e5', dashArray: '6 6', weight: 2 }).addTo(m);
      }
      map = m;
    } catch (_e) { el.innerHTML = L.mapFallbackHtml(); }
  }

  async function loadStatic() {
    const [meta, units, sites, flags] = await Promise.all([
      call(() => api.status()), call(() => api.units()), call(() => api.sites()), call(() => api.getFlags()),
    ]);
    data.meta = meta && meta.ok !== false ? meta : data.meta;
    data.units = units && units.ok !== false && Array.isArray(units.units) ? units.units : [];
    data.sites = sites && sites.ok !== false && Array.isArray(sites.sites) ? sites.sites : [];
    data.flags = flags && flags.ok !== false && flags.flags ? flags.flags : {};
    loaded = true;
  }

  async function search() {
    const q = L.buildQuery(state);
    const mine = ++seq;
    data.ticket = null; data.followupId = ''; data.pick = null;
    if (!q) { data.result = null; render(); return; }
    data.busy = true; data.error = ''; render();
    const result = await call(() => api.search(q));
    let pick = null;
    if (q.mode === 'unit') pick = await call(() => api.pickForUnit(q.unitId));
    if (mine !== seq) return;
    data.busy = false;
    data.result = result;
    data.pick = pick;
    if (result && result.meta && result.meta.ok !== false) data.meta = result.meta;
    render();
  }

  async function activate() {
    if (!loaded) { await loadStatic(); }
    render();
    if (L.buildQuery(state)) await search();
  }

  async function _flag(el, patch) {
    const card = el.closest('.cbd-card');
    if (!card) return;
    const name = card.dataset.name;
    const r = await call(() => api.setFlag(Object.assign({ name }, patch)));
    if (!r || r.ok === false) { toast('Could not save the flag (' + ((r && r.code) || 'error') + ')'); return; }
    if (r.flag) data.flags[card.dataset.key] = r.flag;
    await search();
  }

  async function _ticket() {
    if (state.mode !== 'unit' || !state.unitId) return;
    const p = await call(() => api.ticketPreview({ unitId: state.unitId }));
    data.ticket = p;
    data.followupId = p && p.ok !== false && p.followupId ? String(p.followupId) : '';
    render();
  }

  async function onClick(e) {
    const el = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-action]') : null;
    if (!el) return;
    const ds = el.dataset || {};
    switch (ds.action) {
      case 'mode': state.mode = ds.mode; data.result = null; data.pick = null; data.ticket = null; render(); if (L.buildQuery(state)) await search(); break;
      case 'unit-type': state.unitType = state.unitType === ds.type ? null : ds.type; await search(); break;
      case 'show': state.show = ds.show === 'all' ? 'all' : 'eligible'; await search(); break;
      case 'toggle': if (['reach', 'mobile', 'cng', 'hideFull'].includes(ds.key)) { state[ds.key] = !state[ds.key]; await search(); } break;
      case 'network': {
        const i = state.networks.indexOf(ds.key);
        if (i >= 0) state.networks.splice(i, 1); else if (L.NETWORKS.includes(ds.key)) state.networks.push(ds.key);
        await search(); break;
      }
      case 'address-go': await search(); break;
      case 'refresh': {
        const r = await call(() => api.refresh(true));
        if (r && r.ok !== false) data.meta = r; else toast('Refresh failed (' + ((r && r.code) || 'error') + ')');
        await loadStatic(); await search(); break;
      }
      case 'flag-on': {
        const card = el.closest('.cbd-card');
        await _flag(el, { on: !(card && card.dataset.on === 'true') }); break;
      }
      case 'flag-st': await _flag(el, { st: ds.st }); break;
      case 'flag-stars': {
        const card = el.closest('.cbd-card');
        const n = Number(ds.stars);
        await _flag(el, { stars: card && Number(card.dataset.stars) === n ? null : n }); break;
      }
      case 'make-pick': {
        const card = el.closest('.cbd-card');
        if (!card || !state.unitId) break;
        const mine = data.overrideKey === card.dataset.key;
        const r = await call(() => (mine ? api.clearPick(state.unitId) : api.setPick(state.unitId, card.dataset.name)));
        if (!r || r.ok === false) { toast('Could not save your pick (' + ((r && r.code) || 'error') + ')'); break; }
        data.overrideKey = mine ? '' : card.dataset.key;
        await search(); break;
      }
      case 'use-tow': {
        const card = el.closest('.cbd-card');
        const c = card && data.result && (data.result.dealers || []).find((x) => x.key === card.dataset.key);
        if (c && d.bus) d.bus.emit('contacts:use-address', { street: c.address || '', city: c.city || '', state: c.state || '', zip: '', name: c.name });
        break;
      }
      case 'ticket-preview': await _ticket(); break;
      case 'ticket-close': data.ticket = null; render(); break;
      case 'ticket-copy': {
        const text = data.ticket && (data.ticket.text || data.ticket.fallbackText);
        if (text && typeof d.copy === 'function') { await d.copy(text); toast('Ticket text copied'); }
        break;
      }
      case 'recompute': {
        if (!data.followupId) break;
        const r = await call(() => api.recomputePick(data.followupId));
        if (r && r.ok === false) toast('Recompute failed (' + (r.code || 'error') + ')');
        await search(); break;
      }
      case 'edit-site': if (d.bus) d.bus.emit('contacts:edit-site', { siteCode: state.siteCode }); break;
      default: break;
    }
  }

  async function onChange(e) {
    const t = e && e.target;
    const act = t && t.dataset ? t.dataset.action : '';
    if (act === 'unit-select') { state.unitId = t.value || ''; data.overrideKey = ''; await search(); }
    else if (act === 'site-select') { state.siteCode = t.value || ''; await search(); }
    else if (act === 'address-input') { state.address = String(t.value || ''); }
    else if (act === 'radius') { state.radiusMi = Number(t.value) || 60; await search(); }
    else if (act === 'flag-note') { await _flag(t, { note: String(t.value || '').slice(0, 200) }); }
  }

  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);

  return {
    root, state, data, activate, search, render, onClick, onChange,
    /** "Find dealers near here" from the Sites tab. */
    findNearSite(code) { state.mode = 'site'; state.siteCode = String(code || '').toUpperCase(); data.result = null; data.pick = null; data.ticket = null; },
    destroy() { if (map && typeof map.remove === 'function') { try { map.remove(); } catch (_e) { /* ignore */ } } map = null; },
  };
}

/** Lazy Leaflet loader (vendored under renderer/src/vendor/leaflet, bundled by vite; no CDN). */
// The stylesheet is attached with a <link> tag: a dynamic import() of a .css
// file only works when vite transforms it, and the app can serve the renderer
// untransformed (strict MIME check rejects text/css as a module script).
function _ensureLeafletCss() {
  try {
    if (typeof document === 'undefined' || document.getElementById('leaflet-css')) return;
    const link = document.createElement('link');
    link.id = 'leaflet-css';
    link.rel = 'stylesheet';
    link.href = new URL('../../vendor/leaflet/leaflet.css', import.meta.url).href;
    document.head.appendChild(link);
  } catch (_e) { /* the map still works without its stylesheet, just unstyled */ }
}

export async function loadLeafletLazy() {
  _ensureLeafletCss();
  try {
    return await import('../../vendor/leaflet/leaflet-src.esm.js');
  } catch (_e) {
    return null;
  }
}
