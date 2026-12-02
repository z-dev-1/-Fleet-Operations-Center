/**
 * views/asana.js -- Asana tab.
 *
 * Left: Asana itself, embedded in the app. The page is a main-process
 * WebContentsView (src/asana/embed.js) on the app's Asana sign-in; this view
 * only reports where it should sit (#as-stage) and hides it when another tab,
 * the Settings drawer, the AI config panel, or the image viewer is showing
 * (a native view always paints above the page).
 *
 * Right: SOS / EOS emails for every scope the scheduler emails, rendered as
 * Outlook-style images (src/asana/email-image.js). Drag one onto an Asana task
 * to attach it, or copy it and paste. Read-only: nothing is sent and the
 * scheduled SOS/EOS is untouched.
 */

import bus from '../bus.js';
import { addTab } from '../components/toolbar.js';
import { asana as asanaBridge } from '../bridge.js';

const ASANA_LOGO = '<svg class="as-logo" viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true">'
  + '<circle cx="12" cy="7" r="4.6" fill="#F06A6A"/><circle cx="5.6" cy="16.4" r="4.6" fill="#F06A6A"/>'
  + '<circle cx="18.4" cy="16.4" r="4.6" fill="#F06A6A"/></svg>';

const BLOCKING_OVERLAYS = ['#settings-drawer', '#ai-config-overlay'];

let _root = null;
let _stage = null;
let _active = false;
let _lightbox = false;
let _raf = 0;
let _lastRect = '';

const _em = { series: null, scopes: [], loaded: false, cards: new Map(), generation: 0 };

function _esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function _toast(type, message) { bus.emit('ui:toast', { type, message, duration: 3500 }); }
function _unwrap(r) {
  if (r && typeof r === 'object' && !Array.isArray(r) && r.ok === false) throw new Error(r.error || 'Request failed');
  return r;
}
function _q(sel) { return _root ? _root.querySelector(sel) : null; }

// ── Styles ──────────────────────────────────────────────────────────────────
function _injectStyles() {
  if (document.getElementById('as-styles')) return;
  const s = document.createElement('style');
  s.id = 'as-styles';
  s.textContent = `
    #view-asana { flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
    .as-logo { vertical-align: -0.12em; }
    .as-head { display: flex; align-items: center; gap: 6px; padding: 6px 10px; border-bottom: 1px solid var(--bdr, #30363d); flex-shrink: 0; }
    .as-title { font-size: 13px; font-weight: 700; display: flex; align-items: center; gap: 6px; margin-right: 6px; }
    .as-spacer { flex: 1; }
    .as-btn { background: var(--el, #161b22); color: var(--txt, #e6edf3); border: 1px solid var(--bdr, #30363d); border-radius: 6px; padding: 4px 9px; font-size: 11px; font-weight: 600; cursor: pointer; font-family: inherit; white-space: nowrap; }
    .as-btn:hover:not(:disabled) { border-color: var(--acc, #58a6ff); }
    .as-btn:disabled { opacity: .5; cursor: default; }
    .as-body { display: flex; flex: 1; min-height: 0; }
    .as-stage { flex: 1; min-width: 0; display: flex; align-items: center; justify-content: center; text-align: center; font-size: 12px; color: var(--txt2, #8b949e); background: #fff; }
    .as-stage-msg { background: var(--panel, #0d1117); padding: 14px 18px; border-radius: 8px; line-height: 1.6; }
    .as-side { width: 372px; flex-shrink: 0; display: flex; flex-direction: column; min-height: 0; border-left: 1px solid var(--bdr, #30363d); background: var(--panel, #0d1117); }
    .as-side.collapsed { width: 34px; }
    .as-side.collapsed .as-side-body, .as-side.collapsed .as-side-title, .as-side.collapsed .as-side-ctrls { display: none; }
    .as-side-head { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--bdr, #30363d); flex-wrap: wrap; }
    .as-side-title { font-size: 12px; font-weight: 700; }
    .as-side-ctrls { display: flex; align-items: center; gap: 4px; margin-left: auto; }
    .as-chip { background: transparent; color: var(--txt2, #8b949e); border: 1px solid var(--bdr, #30363d); border-radius: 12px; padding: 2px 9px; font-size: 11px; font-weight: 700; cursor: pointer; font-family: inherit; }
    .as-chip.on { color: var(--txt, #e6edf3); border-color: #F06A6A; background: rgba(240,106,106,.12); }
    .as-collapse { background: transparent; border: none; color: var(--txt2, #8b949e); cursor: pointer; font-size: 13px; padding: 0 2px; }
    .as-side-body { flex: 1; min-height: 0; overflow-y: auto; padding: 8px 10px 12px; display: flex; flex-direction: column; gap: 10px; }
    .as-hint { font-size: 10.5px; color: var(--txt2, #8b949e); line-height: 1.5; }
    .as-card { border: 1px solid var(--bdr, #30363d); border-radius: 8px; background: var(--el, #161b22); overflow: hidden; }
    .as-card-top { padding: 7px 9px 6px; }
    .as-card-title { font-size: 12px; font-weight: 700; }
    .as-card-sub { font-size: 10.5px; color: var(--txt2, #8b949e); margin-top: 2px; word-break: break-word; }
    .as-thumb-wrap { background: #fff; border-top: 1px solid var(--bdr, #30363d); border-bottom: 1px solid var(--bdr, #30363d); max-height: 260px; overflow: hidden; position: relative; }
    .as-thumb { display: block; width: 100%; cursor: grab; }
    .as-thumb:active { cursor: grabbing; }
    .as-thumb-fade { position: absolute; left: 0; right: 0; bottom: 0; height: 36px; background: linear-gradient(rgba(255,255,255,0), #fff); pointer-events: none; }
    .as-thumb-pending { padding: 26px 10px; text-align: center; font-size: 11px; color: #57606a; }
    .as-card-actions { display: flex; gap: 4px; padding: 6px 8px; flex-wrap: wrap; }
    .as-mini { background: transparent; color: var(--txt, #e6edf3); border: 1px solid var(--bdr, #30363d); border-radius: 5px; padding: 3px 7px; font-size: 10.5px; font-weight: 600; cursor: pointer; font-family: inherit; }
    .as-mini:hover:not(:disabled) { border-color: var(--acc, #58a6ff); }
    .as-mini:disabled { opacity: .45; cursor: default; }
    .as-mini.as-drag { border-style: dashed; border-color: #F06A6A; cursor: grab; }
    .as-err { color: var(--red, #f85149); font-size: 10.5px; padding: 0 9px 7px; }
    #as-lightbox { position: fixed; inset: 0; z-index: 9500; background: rgba(1,4,9,.82); display: none; flex-direction: column; }
    #as-lightbox.open { display: flex; }
    .as-lb-bar { display: flex; align-items: center; gap: 8px; padding: 8px 14px; color: #e6edf3; font-size: 12px; font-weight: 600; }
    .as-lb-scroll { flex: 1; min-height: 0; overflow: auto; display: flex; justify-content: center; padding: 0 14px 18px; }
    .as-lb-scroll img { max-width: min(1320px, 100%); height: auto; align-self: flex-start; box-shadow: 0 8px 30px rgba(0,0,0,.5); background: #fff; }
  `;
  document.head.appendChild(s);
}

function _shell() {
  return `
    <div class="as-head">
      <div class="as-title">${ASANA_LOGO} Asana</div>
      <button class="as-btn" type="button" data-nav="home" title="My Tasks">⌂ My Tasks</button>
      <button class="as-btn" type="button" data-nav="back" title="Back">←</button>
      <button class="as-btn" type="button" data-nav="forward" title="Forward">→</button>
      <button class="as-btn" type="button" data-nav="reload" title="Reload">↻</button>
      <span class="as-spacer"></span>
      <button class="as-btn" type="button" id="as-popout" title="Open Asana in its own window">⧉ Pop out</button>
    </div>
    <div class="as-body">
      <div class="as-stage" id="as-stage"><div class="as-stage-msg">Loading Asana…<br/>The first time, Asana may ask for your email, then finish the Amazon sign-in here.</div></div>
      <aside class="as-side" id="as-side" aria-label="SOS and EOS emails">
        <div class="as-side-head">
          <button class="as-collapse" type="button" id="as-side-toggle" title="Hide or show the email panel" aria-expanded="true">⟩</button>
          <span class="as-side-title">✉ SOS / EOS emails</span>
          <span class="as-side-ctrls">
            <button class="as-chip" type="button" data-series="SOS">SOS</button>
            <button class="as-chip" type="button" data-series="EOS">EOS</button>
            <button class="as-mini" type="button" id="as-em-refresh" title="Rebuild all emails from the latest data">↻</button>
          </span>
        </div>
        <div class="as-side-body" id="as-side-body">
          <div class="as-hint">Built from the same data as the scheduled email, shown the way it looks in Outlook. Nothing is sent.<br/>
          <b>Drag</b> an email onto an Asana task to attach it, or <b>Copy</b> it and paste with Ctrl+V.</div>
          <div id="as-cards"><div class="as-hint">Loading…</div></div>
        </div>
      </aside>
    </div>
  `;
}

// ── Embedded Asana positioning ──────────────────────────────────────────────
function _blocked() {
  if (_lightbox) return true;
  return BLOCKING_OVERLAYS.some((sel) => { const el = document.querySelector(sel); return !!(el && el.classList.contains('open')); });
}

async function _report() {
  _raf = 0;
  if (!_active || _blocked() || !_stage) {
    if (_lastRect !== 'hidden') { _lastRect = 'hidden'; try { await asanaBridge.embedBounds(null); } catch (_) {} }
    return;
  }
  const r = _stage.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return;
  const rect = { x: r.left, y: r.top, width: r.width, height: r.height };
  const key = [rect.x, rect.y, rect.width, rect.height].map(Math.round).join(',');
  if (key === _lastRect) return;
  _lastRect = key;
  try { _unwrap(await asanaBridge.embedBounds(rect)); }
  catch (e) { _lastRect = ''; _toast('error', 'Could not show Asana: ' + e.message); }
}
function _schedule() { if (!_raf) _raf = requestAnimationFrame(() => { _report(); }); }

// ── Email cards ─────────────────────────────────────────────────────────────
function _scopeLabel(s) { return s.operator + (s.domicile && s.domicile !== 'ALL' ? ' / ' + s.domicile : ''); }
function _scopeKey(s) { return s.operator + '|' + (s.domicile || 'ALL'); }

function _setSeriesChips() {
  _root.querySelectorAll('[data-series]').forEach((b) => b.classList.toggle('on', b.dataset.series === _em.series));
}

function _cardHtml(s) {
  const c = _em.cards.get(_scopeKey(s)) || {};
  const thumb = c.thumb
    ? `<div class="as-thumb-wrap"><img class="as-thumb" draggable="true" data-drag="png" data-key="${_esc(_scopeKey(s))}" src="${c.thumb}" alt="${_esc(c.subject || _scopeLabel(s))}" title="Drag onto an Asana task, or click to view full size"/>${c.height > 520 ? '<div class="as-thumb-fade"></div>' : ''}</div>`
    : `<div class="as-thumb-wrap"><div class="as-thumb-pending">${c.error ? 'Could not build this email' : 'Building…'}</div></div>`;
  const dis = c.id ? '' : ' disabled';
  return `<div class="as-card" data-card="${_esc(_scopeKey(s))}">
    <div class="as-card-top"><div class="as-card-title">${_esc(_scopeLabel(s))}</div>
      <div class="as-card-sub">${_esc(c.subject || (_em.series + ' email'))}${c.truncated ? ' · image cut off (very long email)' : ''}</div></div>
    ${thumb}
    ${c.error ? `<div class="as-err">${_esc(c.error)}</div>` : ''}
    <div class="as-card-actions">
      <button class="as-mini" type="button" data-act="copy" data-key="${_esc(_scopeKey(s))}"${dis} title="Copy the image, then paste into Asana with Ctrl+V">⧉ Copy</button>
      <span class="as-mini as-drag" draggable="${c.id ? 'true' : 'false'}" data-drag="png" data-key="${_esc(_scopeKey(s))}" title="Drag the image onto an Asana task">⠿ Drag image</span>
      <span class="as-mini as-drag" draggable="${c.id ? 'true' : 'false'}" data-drag="eml" data-key="${_esc(_scopeKey(s))}" title="Drag the email file (.eml, opens in Outlook) onto an Asana task">⠿ Drag .eml</span>
      <button class="as-mini" type="button" data-act="view" data-key="${_esc(_scopeKey(s))}"${dis}>⤢ View</button>
      <button class="as-mini" type="button" data-act="save" data-key="${_esc(_scopeKey(s))}"${dis} title="Save the .eml file">⤓</button>
    </div>
  </div>`;
}

function _renderCards() {
  const el = _q('#as-cards');
  if (!el) return;
  if (!_em.scopes.length) { el.innerHTML = '<div class="as-hint">No operators with SOS/EOS recipients were found.</div>'; return; }
  el.innerHTML = _em.scopes.map(_cardHtml).join('');
}
function _renderCard(s) {
  const el = _q('[data-card="' + CSS.escape(_scopeKey(s)) + '"]');
  if (!el) { _renderCards(); return; }
  el.outerHTML = _cardHtml(s);
}

async function _loadScopes() {
  try {
    const r = _unwrap(await asanaBridge.emailScopes());
    _em.scopes = (r && Array.isArray(r.scopes)) ? r.scopes : [];
    if (!_em.series) _em.series = (r && r.defaultSeries) || 'SOS';
    _em.loaded = true;
  } catch (e) {
    const el = _q('#as-cards');
    if (el) el.innerHTML = '<div class="as-err">Could not load operators: ' + _esc(e.message) + '</div>';
    return false;
  }
  return true;
}

async function _buildAll() {
  if (!_em.loaded && !(await _loadScopes())) return;
  _setSeriesChips();
  const gen = ++_em.generation;
  _em.cards.clear();
  _renderCards();
  const btn = _q('#as-em-refresh');
  if (btn) btn.disabled = true;
  for (const s of _em.scopes) {
    if (gen !== _em.generation) return;          // series switched / refreshed mid-run
    try {
      const r = _unwrap(await asanaBridge.emailRender({ operator: s.operator, domicile: s.domicile || 'ALL', series: _em.series }));
      if (gen !== _em.generation) return;
      _em.cards.set(_scopeKey(s), { id: r.id, subject: r.subject, thumb: r.thumb, height: r.height, truncated: r.truncated });
    } catch (e) {
      if (gen !== _em.generation) return;
      _em.cards.set(_scopeKey(s), { error: e.message });
    }
    _renderCard(s);
  }
  if (btn && gen === _em.generation) btn.disabled = false;
}

function _cardFor(key) { return _em.cards.get(key) || {}; }

async function _copy(key) {
  const c = _cardFor(key);
  if (!c.id) return;
  try { _unwrap(await asanaBridge.emailCopyImage(c.id)); _toast('success', 'Email image copied. Paste it into Asana with Ctrl+V'); }
  catch (e) { _toast('error', 'Copy failed: ' + e.message); }
}

async function _save(key) {
  const c = _cardFor(key);
  if (!c.id) return;
  try { const r = _unwrap(await asanaBridge.emailSave(c.id)); if (r && r.ok) _toast('success', 'Saved ' + r.path); }
  catch (e) { _toast('error', 'Save failed: ' + e.message); }
}

// Full-size viewer. The embedded Asana view hides while it's open (it would paint on top).
async function _view(key) {
  const c = _cardFor(key);
  if (!c.id) return;
  let lb = document.getElementById('as-lightbox');
  if (!lb) {
    lb = document.createElement('div');
    lb.id = 'as-lightbox';
    lb.setAttribute('role', 'dialog');
    lb.setAttribute('aria-modal', 'true');
    lb.innerHTML = `<div class="as-lb-bar"><span id="as-lb-title"></span><span style="flex:1"></span>
      <button class="as-btn" type="button" id="as-lb-copy">⧉ Copy image</button>
      <button class="as-btn" type="button" id="as-lb-close">✕ Close</button></div>
      <div class="as-lb-scroll"><img id="as-lb-img" alt=""/></div>`;
    document.body.appendChild(lb);
    lb.querySelector('#as-lb-close').addEventListener('click', _closeView);
    lb.addEventListener('click', (e) => { if (e.target === lb || e.target.classList.contains('as-lb-scroll')) _closeView(); });
    document.addEventListener('keydown', (e) => { if (_lightbox && e.key === 'Escape') _closeView(); });
  }
  lb.querySelector('#as-lb-copy').onclick = () => _copy(key);
  lb.querySelector('#as-lb-title').textContent = c.subject || '';
  const img = lb.querySelector('#as-lb-img');
  img.src = c.thumb;
  _lightbox = true;
  lb.classList.add('open');
  _schedule();
  try {
    const r = _unwrap(await asanaBridge.emailImage(c.id));
    if (_lightbox) img.src = r.dataUrl;
  } catch (e) { _toast('error', 'Could not load the full image: ' + e.message); }
}
function _closeView() {
  const lb = document.getElementById('as-lightbox');
  if (lb) lb.classList.remove('open');
  _lightbox = false;
  _lastRect = '';
  _schedule();
}

// ── Wiring ──────────────────────────────────────────────────────────────────
function _wire() {
  _root.addEventListener('click', (e) => {
    const b = e.target.closest('button, img.as-thumb');
    if (!b || !_root.contains(b)) return;
    if (b.dataset.nav) { asanaBridge.embedNav(b.dataset.nav).catch(() => {}); return; }
    if (b.dataset.series) {
      if (b.dataset.series !== _em.series) { _em.series = b.dataset.series; _buildAll(); }
      return;
    }
    if (b.id === 'as-em-refresh') { _buildAll(); return; }
    if (b.id === 'as-popout') { asanaBridge.openInApp().catch(() => {}); return; }
    if (b.id === 'as-side-toggle') {
      const side = _q('#as-side');
      const collapsed = side.classList.toggle('collapsed');
      b.textContent = collapsed ? '⟨' : '⟩';
      b.setAttribute('aria-expanded', String(!collapsed));
      _lastRect = '';
      _schedule();
      return;
    }
    if (b.classList.contains('as-thumb')) { _view(b.dataset.key); return; }
    const key = b.dataset.key;
    if (b.dataset.act === 'copy') _copy(key);
    else if (b.dataset.act === 'view') _view(key);
    else if (b.dataset.act === 'save') _save(key);
  });

  // Native OS drag of the PNG / .eml (main starts it; Asana accepts it as an attachment).
  _root.addEventListener('dragstart', (e) => {
    const t = e.target.closest && e.target.closest('[data-drag]');
    if (!t) return;
    e.preventDefault();
    const c = _cardFor(t.dataset.key);
    if (c.id) asanaBridge.emailStartDrag(c.id, t.dataset.drag);
  });

  if (typeof ResizeObserver === 'function') new ResizeObserver(_schedule).observe(_stage);
  window.addEventListener('resize', _schedule);

  // Hide the embed while the Settings drawer / AI config panel is open over it.
  const mo = new MutationObserver(() => { _lastRect = ''; _schedule(); });
  const watch = () => BLOCKING_OVERLAYS.forEach((sel) => {
    const el = document.querySelector(sel);
    if (el && !el.__asWatched) { el.__asWatched = true; mo.observe(el, { attributes: true, attributeFilter: ['class'] }); }
  });
  watch();

  bus.on('ui:view-change', ({ to } = {}) => {
    if (to === 'settings') { watch(); _lastRect = ''; _schedule(); return; }
    _active = to === 'asana';
    _root.style.display = _active ? 'flex' : 'none';
    _lastRect = '';
    _schedule();
    if (_active && !_em.cards.size && _em.generation === 0) _buildAll();
  });
}

export function init(container) {
  if (_root) return _root;
  _injectStyles();
  _root = document.createElement('div');
  _root.id = 'view-asana';
  _root.className = 'view';
  _root.style.display = 'none';
  _root.innerHTML = _shell();
  container.appendChild(_root);
  _stage = _root.querySelector('#as-stage');
  _wire();
  const tab = addTab({ key: 'asana', view: 'asana', label: 'Asana', icon: '' });
  const ic = tab && tab.querySelector('.tb-tab-icon');
  if (ic) ic.innerHTML = ASANA_LOGO;
  return _root;
}
