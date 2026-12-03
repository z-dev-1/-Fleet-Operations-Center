/**
 * views/autopilot.js -- Fleet Autopilot V1 dashboard (read-only / shadow mode, §B12.2).
 *
 * Self-registering view: creates a hidden #view-autopilot on the views mount, adds an
 * "Autopilot" toolbar tab through components/toolbar.js addTab(), and shows / hides itself on
 * bus 'ui:view-change' like views/zoom-hub.js. Styles are injected once as #ap-styles with an
 * .ap- prefix, so no shared CSS file changes. Status is polled every 15 s only while the view
 * is visible and refreshed on 'autopilot:changed'.
 *
 * Layout (phase 2 Part C): header (mode pill, last / next run, watched count, Pause, Run now, ⚙),
 * banners, KPI tiles, tabs Needs You · Staged · Watching · Activity with a search box, follow-up
 * cards, the case drawer (V2: trace, record, proposals, Deep investigate, review) and the ⚙
 * settings drawer (master switch, per-action modes, rules, message style, scope, Just Me DM,
 * Advanced: the former Controls and Diagnostics). The cases list and the coverage / units tables
 * live in collapsible sections of the Watching tab. Every data value is set with
 * textContent / setAttribute; the view never assigns innerHTML (the shell is built node by node).
 */
import defaultBus from '../bus.js';
import { addTab as defaultAddTab } from '../components/toolbar.js';
import defaultApi from './autopilot-api.js';
import * as L from './autopilot-logic.js';
import { badgeForRef } from './verify-badge.js';
import defaultState from '../state.js';
import defaultToast from '../components/toast.js';
import defaultModal from '../components/modal.js';
import {
  openDecisivReplyModal as defaultOpenDecisivReply, openCommentModal as defaultOpenComment, renderFollowUpText as defaultRenderFollowUpText,
  openEscalationModal as defaultOpenEscalation,
} from './relay-actions.js';
import { openDtnaCommentModal as defaultOpenDtnaComment } from './dtna-actions.js';

const STYLE_ID = 'ap-styles';
const DTNA_CASE_ID_RE = /^500[A-Za-z0-9]{15}$/;
const POLL_MS = 15000;
const PAGE = 50;

// Theme tokens only (fleet.css --bg/--panel/--card/--el/--bdr/--txt/--txt2/--acc/--grn/--red/--org/--ylw/--pur and
// the --redd/--grnd/--orgd/--purd/--adim tints), so every theme applies. Transitions only; no animation.
const CSS = `
.ap-root { flex-direction: column; gap: 12px; padding: 14px 18px 24px; overflow: auto; height: 100%; box-sizing: border-box; color: var(--txt); background: var(--bg); font-size: 13px; }
.ap-head { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; padding: 10px 14px; background: var(--panel); border: 1px solid var(--bdr); border-radius: 10px; }
.ap-head-main { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ap-title { font-size: 17px; font-weight: 650; letter-spacing: .2px; }
.ap-pill { display: inline-flex; align-items: center; padding: 2px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; border: 1px solid var(--bdr); }
.ap-pill--ok { color: var(--grn); background: var(--grnd); border-color: color-mix(in srgb, var(--grn) 40%, transparent); }
.ap-pill--info { color: var(--acc); background: var(--adim); border-color: color-mix(in srgb, var(--acc) 40%, transparent); }
.ap-pill--warn { color: var(--org); background: var(--orgd); border-color: color-mix(in srgb, var(--org) 40%, transparent); }
.ap-pill--mute { color: var(--txt2); background: var(--el); }
.ap-meta { display: flex; gap: 16px; flex-wrap: wrap; font-size: 12px; color: var(--txt2); }
.ap-meta b { color: var(--txt); font-weight: 600; margin-left: 4px; }
.ap-head-actions { margin-left: auto; display: flex; gap: 8px; align-items: center; }
.ap-banners { display: flex; flex-direction: column; gap: 6px; }
.ap-banners:empty { display: none; }
.ap-banner { padding: 7px 12px; border-radius: 8px; font-size: 12px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; border: 1px solid var(--bdr); }
.ap-banner--info { background: var(--adim); border-color: color-mix(in srgb, var(--acc) 35%, transparent); color: var(--txt); }
.ap-banner--warn { background: var(--orgd); border-color: color-mix(in srgb, var(--org) 40%, transparent); }
.ap-banner--bad { background: var(--redd); border-color: color-mix(in srgb, var(--red) 40%, transparent); }
.ap-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.ap-kpi { position: relative; text-align: left; padding: 10px 12px 10px 14px; border-radius: 10px; background: var(--card); border: 1px solid var(--bdr); color: var(--txt); cursor: pointer; font: inherit; transition: border-color .15s, background .15s; overflow: hidden; }
.ap-kpi::before { content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 3px; background: var(--kpi, var(--acc)); }
.ap-kpi:hover { border-color: var(--kpi, var(--acc)); }
.ap-kpi[aria-current="true"] { border-color: var(--kpi, var(--acc)); background: var(--el); }
.ap-kpi-val { font-size: 24px; font-weight: 700; line-height: 1.1; color: var(--kpi, var(--txt)); }
.ap-kpi-lbl { font-size: 12px; font-weight: 600; margin-top: 2px; }
.ap-kpi-sub { font-size: 11px; color: var(--txt2); margin-top: 2px; }
.ap-kpi--red { --kpi: var(--red); } .ap-kpi--acc { --kpi: var(--acc); } .ap-kpi--org { --kpi: var(--org); }
.ap-kpi--ylw { --kpi: var(--ylw); } .ap-kpi--grn { --kpi: var(--grn); } .ap-kpi--pur { --kpi: var(--pur); }
.ap-tabbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; border-bottom: 1px solid var(--bdr); padding-bottom: 0; }
.ap-tabs { display: flex; gap: 2px; }
.ap-tab { font: inherit; font-size: 13px; font-weight: 600; color: var(--txt2); background: transparent; border: 0; border-bottom: 2px solid transparent; padding: 8px 12px; cursor: pointer; display: inline-flex; gap: 6px; align-items: center; }
.ap-tab:hover { color: var(--txt); }
.ap-tab[aria-selected="true"] { color: var(--txt); border-bottom-color: var(--acc); }
.ap-count { font-size: 11px; font-weight: 600; padding: 0 6px; border-radius: 999px; background: var(--el); color: var(--txt2); }
.ap-tab[aria-selected="true"] .ap-count { background: var(--adim); color: var(--acc); }
.ap-search { margin-left: auto; min-width: 240px; font: inherit; font-size: 12.5px; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--bdr); background: var(--panel); color: var(--txt); }
.ap-chip { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; padding: 2px 4px 2px 10px; border-radius: 999px; background: var(--adim); color: var(--acc); border: 1px solid color-mix(in srgb, var(--acc) 35%, transparent); }
.ap-chip button { font: inherit; border: 0; background: transparent; color: inherit; cursor: pointer; padding: 0 6px; }
.ap-panel { display: flex; flex-direction: column; gap: 10px; }
.ap-empty { padding: 26px 14px; text-align: center; color: var(--txt2); border: 1px dashed var(--bdr); border-radius: 10px; font-size: 12.5px; }
.ap-card { background: var(--card); border: 1px solid var(--bdr); border-left: 4px solid var(--kind, var(--acc)); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; }
.ap-card--question { --kind: var(--red); } .ap-card--update { --kind: var(--acc); } .ap-card--release { --kind: var(--grn); }
.ap-card--relay { --kind: var(--pur); } .ap-card--proposal { --kind: var(--org); }
.ap-card-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ap-kind { font-size: 11px; font-weight: 700; letter-spacing: .3px; text-transform: uppercase; color: var(--kind); background: color-mix(in srgb, var(--kind) 14%, transparent); padding: 2px 8px; border-radius: 6px; }
.ap-tag { font-size: 10.5px; font-weight: 700; letter-spacing: .3px; padding: 2px 7px; border-radius: 6px; border: 1px solid var(--bdr); color: var(--txt2); }
.ap-tag--info { color: var(--acc); border-color: color-mix(in srgb, var(--acc) 40%, transparent); }
.ap-tag--warn { color: var(--org); border-color: color-mix(in srgb, var(--org) 45%, transparent); background: var(--orgd); }
.ap-tag--bad { color: var(--red); border-color: color-mix(in srgb, var(--red) 45%, transparent); background: var(--redd); }
.ap-card-time { margin-left: auto; font-size: 11px; color: var(--txt2); }
.ap-card-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.ap-card-unit { font-size: 15px; font-weight: 700; }
.ap-card-facts { display: flex; gap: 6px 14px; flex-wrap: wrap; font-size: 12px; color: var(--txt2); }
.ap-card-facts span + span::before { content: '·'; margin-right: 14px; margin-left: -8px; color: var(--bdr); }
.ap-card-to { font-size: 12px; color: var(--txt2); }
.ap-card-to b { color: var(--txt); font-weight: 600; }
.ap-text-lbl { font-size: 11px; font-weight: 600; color: var(--txt2); text-transform: uppercase; letter-spacing: .3px; }
.ap-card-text { margin: 0; padding: 10px 12px; background: var(--bg); border: 1px solid var(--bdr); border-radius: 8px; font-family: 'Cascadia Mono', Consolas, ui-monospace, monospace; font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; color: var(--txt); }
.ap-why-title { font-size: 11px; font-weight: 600; color: var(--txt2); text-transform: uppercase; letter-spacing: .3px; }
.ap-why { margin: 0; padding-left: 18px; font-size: 12.5px; display: flex; flex-direction: column; gap: 2px; }
.ap-sources { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; font-size: 12px; color: var(--txt2); }
.ap-link { font: inherit; font-size: 12px; border: 0; background: transparent; color: var(--acc); cursor: pointer; padding: 0; text-decoration: underline; text-underline-offset: 2px; }
.ap-ref { font-size: 12px; color: var(--txt); padding: 1px 6px; border-radius: 5px; background: var(--el); }
.ap-card-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; padding-top: 8px; border-top: 1px solid var(--bdr); }
.ap-card-actions .ap-spacer { flex: 1; }
.ap-details { display: grid; grid-template-columns: max-content 1fr; gap: 3px 14px; font-size: 11.5px; padding: 8px 10px; background: var(--panel); border: 1px solid var(--bdr); border-radius: 8px; }
.ap-details > div:nth-child(odd) { color: var(--txt2); }
.ap-details > div { word-break: break-word; }
.ap-group { display: flex; flex-direction: column; border: 1px solid var(--bdr); border-radius: 10px; overflow: hidden; background: var(--card); }
.ap-group-head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: var(--panel); border-bottom: 1px solid var(--bdr); font-size: 12px; font-weight: 700; letter-spacing: .4px; }
.ap-wrow { display: grid; grid-template-columns: 300px minmax(220px, 1fr) auto; gap: 12px; align-items: center; padding: 8px 12px; border-top: 1px solid var(--bdr); font-size: 12.5px; }
.ap-group-head + .ap-wrow { border-top: 0; }
.ap-wrow-unit b { font-size: 13px; }
.ap-wrow-sub { font-size: 11.5px; color: var(--txt2); }
.ap-wrow-chips { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; align-items: center; }
.ap-mini { font-size: 11px; padding: 1px 7px; border-radius: 6px; background: var(--el); color: var(--txt2); white-space: nowrap; }
.ap-mini--warn { color: var(--org); background: var(--orgd); }
.ap-mini--bad { color: var(--red); background: var(--redd); }
.ap-arow { display: grid; grid-template-columns: 82px 96px 90px minmax(160px, 1fr) minmax(200px, 2fr); gap: 10px; align-items: baseline; padding: 7px 12px; border-top: 1px solid var(--bdr); font-size: 12.5px; }
.ap-arow:first-child { border-top: 0; }
.ap-arow-time { color: var(--txt2); font-size: 11.5px; }
.ap-arow-why { color: var(--txt2); }
.ap-section { border: 1px solid var(--bdr); border-radius: 10px; padding: 10px 12px; background: var(--card); }
.ap-section-title { font-weight: 600; font-size: 13px; margin-bottom: 8px; }
.ap-collapse { border: 1px solid var(--bdr); border-radius: 10px; background: var(--card); }
.ap-collapse-head { width: 100%; display: flex; align-items: center; gap: 8px; font: inherit; font-size: 12.5px; font-weight: 600; color: var(--txt); background: transparent; border: 0; padding: 9px 12px; cursor: pointer; text-align: left; }
.ap-collapse-head .ap-caret { color: var(--txt2); width: 12px; }
.ap-collapse-body { padding: 4px 12px 12px; display: flex; flex-direction: column; gap: 8px; }
.ap-tiles { display: flex; gap: 8px; flex-wrap: wrap; }
.ap-tile { min-width: 110px; padding: 8px 10px; border-radius: 8px; background: var(--el); }
.ap-tile-val { font-size: 18px; font-weight: 600; }
.ap-tile-lbl { font-size: 11px; color: var(--txt2); }
.ap-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 4px 0; font-size: 12px; }
.ap-btn { font: inherit; font-size: 12px; padding: 5px 11px; border-radius: 7px; border: 1px solid var(--bdr); background: var(--el); color: var(--txt); cursor: pointer; transition: border-color .15s, background .15s; }
.ap-btn:hover:not([disabled]) { border-color: var(--acc); }
.ap-btn--primary { background: var(--acc); border-color: var(--acc); color: var(--bg); font-weight: 600; }
.ap-btn--primary:hover:not([disabled]) { filter: brightness(1.08); }
.ap-btn--ghost { background: transparent; color: var(--txt2); }
.ap-btn--icon { padding: 5px 9px; font-size: 14px; line-height: 1; }
.ap-btn[disabled] { opacity: .45; cursor: not-allowed; }
.ap-input { font: inherit; font-size: 12px; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--bdr); background: var(--panel); color: var(--txt); }
.ap-input.ap-invalid { border-color: var(--red); }
.ap-textarea { width: 100%; min-height: 54px; font-family: inherit; box-sizing: border-box; }
.ap-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.ap-table th, .ap-table td { text-align: left; padding: 5px 6px; border-bottom: 1px solid var(--bdr); vertical-align: top; }
.ap-table th { color: var(--txt2); font-weight: 600; }
.ap-table tr.ap-click { cursor: pointer; }
.ap-table tr.ap-click:hover { background: var(--adim); }
.ap-table tr.ap-conflict td { background: var(--orgd); }
.ap-badge { display: inline-block; padding: 1px 7px; border-radius: 10px; font-size: 11px; white-space: nowrap; background: var(--el); }
.ap-badge--info { background: var(--adim); color: var(--acc); }
.ap-badge--busy { background: var(--purd); color: var(--pur); }
.ap-badge--action { background: var(--orgd); color: var(--org); }
.ap-badge--ok { background: var(--grnd); color: var(--grn); }
.ap-badge--warn { background: var(--orgd); color: var(--org); }
.ap-badge--bad { background: var(--redd); color: var(--red); }
.ap-badge--mute { background: var(--el); color: var(--txt2); }
.ap-approval { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 4px; font-size: 10px; background: var(--redd); border: 1px solid color-mix(in srgb, var(--red) 35%, transparent); }
.ap-note { font-size: 11.5px; color: var(--txt2); }
.ap-drawer { position: fixed; top: 48px; right: 0; bottom: 0; width: min(760px, 92vw); background: var(--bg); border-left: 1px solid var(--bdr); padding: 12px 16px; overflow: auto; z-index: 50; box-shadow: -8px 0 24px rgba(0,0,0,.35); box-sizing: border-box; }
.ap-drawer h4 { margin: 12px 0 6px; font-size: 13px; }
.ap-settings { width: min(560px, 94vw); padding: 0; display: flex; flex-direction: column; }
.ap-settings-head { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 10px; padding: 12px 16px; background: var(--panel); border-bottom: 1px solid var(--bdr); }
.ap-settings-head strong { font-size: 15px; }
.ap-settings-head .ap-btn { margin-left: auto; }
.ap-settings-body { padding: 12px 16px 20px; display: flex; flex-direction: column; gap: 12px; }
.ap-sgroup { border: 1px solid var(--bdr); border-radius: 10px; background: var(--card); padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
.ap-sgroup-title { font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; color: var(--txt2); }
.ap-sgroup-help { font-size: 11.5px; color: var(--txt2); margin-top: -4px; }
.ap-srow { display: grid; grid-template-columns: minmax(150px, 1fr) auto; gap: 4px 12px; align-items: center; }
.ap-srow-lbl { font-size: 12.5px; }
.ap-srow-help { grid-column: 1 / -1; font-size: 11px; color: var(--txt2); margin-top: -2px; }
.ap-srow-ctl { display: flex; align-items: center; gap: 6px; justify-content: flex-end; }
.ap-srow-ctl .ap-input[type="number"] { width: 64px; text-align: right; }
.ap-unit { font-size: 11.5px; color: var(--txt2); min-width: 128px; }
.ap-field-err { grid-column: 1 / -1; font-size: 11.5px; color: var(--red); }
.ap-seg { display: inline-flex; border: 1px solid var(--bdr); border-radius: 8px; overflow: hidden; background: var(--panel); }
.ap-seg button { font: inherit; font-size: 11.5px; padding: 4px 10px; min-width: 64px; border: 0; border-left: 1px solid var(--bdr); background: transparent; color: var(--txt2); cursor: pointer; }
.ap-seg button:first-child { border-left: 0; }
.ap-seg button[aria-pressed="true"] { background: var(--adim); color: var(--acc); font-weight: 700; }
.ap-seg button[disabled] { cursor: not-allowed; opacity: .55; }
.ap-switch { position: relative; width: 36px; height: 20px; border-radius: 999px; border: 1px solid var(--bdr); background: var(--el); cursor: pointer; padding: 0; transition: background .15s; }
.ap-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--txt2); transition: left .15s, background .15s; }
.ap-switch[aria-checked="true"] { background: var(--acc); border-color: var(--acc); }
.ap-switch[aria-checked="true"]::after { left: 18px; background: var(--bg); }
.ap-days { display: flex; gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
.ap-day { font: inherit; font-size: 11px; padding: 3px 7px; border-radius: 6px; border: 1px solid var(--bdr); background: transparent; color: var(--txt2); cursor: pointer; }
.ap-day[aria-pressed="true"] { background: var(--adim); color: var(--acc); border-color: color-mix(in srgb, var(--acc) 40%, transparent); }
.ap-readonly { font-size: 12.5px; padding: 6px 10px; border-radius: 8px; background: var(--panel); border: 1px solid var(--bdr); }
.ap-list { margin: 0; padding-left: 18px; font-size: 12px; }
.ap-kv { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; font-size: 12px; }
.ap-grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
.ap-tile.ap-click { cursor: pointer; }
.ap-tile.ap-click:hover { background: var(--adim); }
.ap-trace { display: flex; flex-direction: column; gap: 6px; }
.ap-trace-row { border-left: 2px solid var(--bdr); padding: 2px 0 2px 8px; font-size: 12px; }
`;

const CASE_COLUMNS = ['Unit', 'Domicile', 'State', 'Primary reason', 'Days down', 'ETC', 'Re-check', 'Priority'];
const UNIT_COLUMNS = ['Unit', 'Class', 'Coverage', 'Domicile', 'Operator', 'Owner', 'Case'];

let _state = null;

/**
 * init(mount, deps) -- deps (tests): { bus, addTab, api, document, window }.
 * Returns { root, show, hide, refresh } for tests.
 */
export function init(mount, deps = {}) {
  if (_state) return _state.handle;
  const bus = deps.bus || defaultBus;
  const addTab = deps.addTab || defaultAddTab;
  const api = deps.api || defaultApi;
  const doc = deps.document || (typeof document !== 'undefined' ? document : null);
  const win = deps.window || (typeof window !== 'undefined' ? window : null);
  // Vendor follow-up block: the existing composer / comment modal open pre-filled (design §B13).
  const appState = deps.state || defaultState;
  const toast = deps.toast || defaultToast;
  const modal = deps.modal || defaultModal;
  const openDecisivReply = deps.openDecisivReplyModal || defaultOpenDecisivReply;
  const openComment = deps.openCommentModal || defaultOpenComment;
  const openEscalation = deps.openEscalationModal || defaultOpenEscalation;
  const renderFollowUpText = deps.renderFollowUpText || defaultRenderFollowUpText;
  const openDtnaComment = deps.openDtnaCommentModal || defaultOpenDtnaComment;
  // Card source links open in the in-app window; only https links are passed on.
  const openUrl = deps.openUrl || ((u) => { if (win && win.aap && typeof win.aap.openUrl === 'function') return win.aap.openUrl(u); return null; });
  if (!doc || !mount) return null;

  const root = doc.createElement('div');
  root.id = 'view-autopilot';
  root.className = 'view ap-root';
  root.style.display = 'none';
  const parts = {};
  const part = (k) => parts[k];

  const st = {
    status: null, cases: { items: [], total: 0 }, offset: 0,
    filter: {
      state: '', reason: '', domicile: '', q: '',
      carrier: '', scac: '', vendor: '', phase: '', downtimeMin: '', downtimeMax: '', priorityMin: '', group: '', aiPending: false, tier: '', sort: '',
    },
    coverage: null,
    units: { items: [], total: 0, offset: 0, filter: { coverage: '', eligibility: '', followUp: false } },
    drawer: null, restartPending: false, visible: false, timer: null, unsub: null, message: '',
    // Part C board: the follow-up board, the active tab, search, the tile sub-filter, the ⚙ drawer.
    board: null, boardSeq: 0, verifyEntries: [], tab: 'needs', q: '', sub: '', settings: false, fieldErr: {}, details: new Set(),
    open: { cases: false, units: false, advanced: false },
  };

  // ── DOM helpers (textContent only for data) ─────────────────────────────
  function el(tag, cls, text) {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function clear(node) {
    if (!node) return;
    if (typeof node.replaceChildren === 'function') { node.replaceChildren(); return; }
    while (node.firstChild) node.removeChild(node.firstChild);
  }
  // A collapsible section (closed by default; the body stays in the DOM, hidden).
  function collapse(key, title, body) {
    const box = el('div', 'ap-collapse');
    box.setAttribute('data-collapse', key);
    const head = el('button', 'ap-collapse-head');
    head.type = 'button';
    const caret = el('span', 'ap-caret');
    head.appendChild(caret);
    head.appendChild(el('span', null, title));
    const sync = () => {
      head.setAttribute('aria-expanded', st.open[key] ? 'true' : 'false');
      caret.textContent = st.open[key] ? '▾' : '▸';
      body.style.display = st.open[key] ? '' : 'none';
    };
    head.addEventListener('click', () => { st.open[key] = !st.open[key]; sync(); });
    box.appendChild(head);
    box.appendChild(body);
    sync();
    return box;
  }

  // The static shell, built node by node (no HTML parsing).
  function buildShell() {
    const head = el('div', 'ap-head');
    const hm = head.appendChild(el('div', 'ap-head-main'));
    hm.appendChild(el('div', 'ap-title', '🛰️ Fleet Autopilot'));
    parts.pill = hm.appendChild(el('span', 'ap-pill ap-pill--mute', '—'));
    parts.meta = head.appendChild(el('div', 'ap-meta'));
    parts.headActions = head.appendChild(el('div', 'ap-head-actions'));
    root.appendChild(head);
    parts.banners = root.appendChild(el('div', 'ap-banners'));
    parts.kpis = root.appendChild(el('div', 'ap-kpis'));

    const bar = root.appendChild(el('div', 'ap-tabbar'));
    parts.tabs = bar.appendChild(el('div', 'ap-tabs'));
    parts.tabs.setAttribute('role', 'tablist');
    parts.tabBtns = {};
    for (const [key, label] of L.TABS) {
      const b = el('button', 'ap-tab');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('data-tab', key);
      b.appendChild(el('span', null, label));
      parts.tabBtns[key] = { btn: b, count: b.appendChild(el('span', 'ap-count', '')) };
      b.addEventListener('click', () => selectTab(key, ''));
      parts.tabs.appendChild(b);
    }
    parts.chip = bar.appendChild(el('span', 'ap-chip'));
    parts.chip.style.display = 'none';
    const search = bar.appendChild(el('input', 'ap-search'));
    search.type = 'search';
    search.setAttribute('placeholder', 'Search unit, dealer or component');
    search.setAttribute('aria-label', 'Search unit, dealer or component');
    search.setAttribute('maxlength', '60');
    search.addEventListener('input', () => { st.q = String(search.value || ''); renderLists(); });
    parts.search = search;

    parts.panels = {};
    for (const [key] of L.TABS) {
      const p = el('div', 'ap-panel');
      p.setAttribute('role', 'tabpanel');
      p.setAttribute('data-panel', key);
      parts.panels[key] = root.appendChild(p);
    }
    parts.needsList = parts.panels.needs.appendChild(el('div', 'ap-panel'));
    parts.stagedList = parts.panels.staged.appendChild(el('div', 'ap-panel'));
    parts.watchList = parts.panels.watching.appendChild(el('div', 'ap-panel'));
    parts.activityList = parts.panels.activity.appendChild(el('div', 'ap-panel'));

    // Watching: the investigation cases list and the coverage / units tables (unchanged code, collapsible).
    const cases = el('div', 'ap-collapse-body');
    parts.tiles = cases.appendChild(el('div', 'ap-tiles'));
    parts.filters = cases.appendChild(el('div', 'ap-row'));
    const table = el('table', 'ap-table');
    const thead = el('thead');
    const hr = el('tr');
    for (const h of CASE_COLUMNS) hr.appendChild(el('th', null, h));
    thead.appendChild(hr);
    table.appendChild(thead);
    parts.cases = table.appendChild(el('tbody'));
    cases.appendChild(table);
    parts.pager = cases.appendChild(el('div', 'ap-row'));
    parts.panels.watching.appendChild(collapse('cases', 'All cases (investigations)', cases));
    const units = el('div', 'ap-collapse-body');
    units.appendChild(el('div', 'ap-section-title', 'Coverage'));
    parts.coverage = units.appendChild(el('div', 'ap-tiles'));
    parts.sources = units.appendChild(el('div'));
    units.appendChild(el('div', 'ap-section-title', 'Units'));
    parts.unitFilters = units.appendChild(el('div', 'ap-row'));
    const ut = el('table', 'ap-table');
    const uh = el('tr');
    for (const h of UNIT_COLUMNS) uh.appendChild(el('th', null, h));
    const uth = el('thead'); uth.appendChild(uh); ut.appendChild(uth);
    parts.units = ut.appendChild(el('tbody'));
    units.appendChild(ut);
    parts.unitPager = units.appendChild(el('div', 'ap-row'));
    parts.panels.watching.appendChild(collapse('units', 'Coverage & units', units));

    parts.drawer = root.appendChild(el('div', 'ap-drawer'));
    parts.drawer.style.display = 'none';

    // ⚙ settings drawer; Advanced holds the former Controls and Diagnostics sections.
    const sd = root.appendChild(el('div', 'ap-drawer ap-settings'));
    sd.setAttribute('data-drawer', 'settings');
    sd.setAttribute('role', 'dialog');
    sd.setAttribute('aria-label', 'Autopilot settings');
    sd.style.display = 'none';
    const sh = sd.appendChild(el('div', 'ap-settings-head'));
    sh.appendChild(el('strong', null, '⚙ Autopilot settings'));
    sh.appendChild(el('span', 'ap-note', 'Changes apply on the next run; no restart.'));
    sh.appendChild(btn('Close', () => openSettings(false)));
    parts.settingsBody = sd.appendChild(el('div', 'ap-settings-body'));
    const adv = el('div', 'ap-collapse-body');
    parts.controls = adv.appendChild(el('div'));
    adv.appendChild(el('div', 'ap-section-title', 'Diagnostics'));
    parts.diag = adv.appendChild(el('div'));
    const advWrap = sd.appendChild(el('div', 'ap-settings-body'));
    advWrap.appendChild(collapse('advanced', 'Advanced (investigations, diagnostics, harness, Stop)', adv));
    parts.settings = sd;
  }
  function btn(label, onClick, disabled, title) {
    const b = el('button', 'ap-btn', label);
    b.type = 'button';
    if (disabled) b.disabled = true;
    if (title) b.setAttribute('title', title);
    b.addEventListener('click', () => { if (!b.disabled) onClick(); });
    return b;
  }
  function kv(pairs) {
    const g = el('div', 'ap-kv');
    for (const [k, v] of pairs) { g.appendChild(el('div', 'ap-note', k)); g.appendChild(el('div', null, v == null || v === '' ? '—' : v)); }
    return g;
  }
  function banner(tone, text) { return el('div', 'ap-banner ap-banner--' + tone, text); }
  function note(msg) { st.message = msg || ''; renderBanners(); }

  async function call(p) {
    let r;
    try { r = await p; } catch (_) { r = { ok: false, code: 'INTERNAL' }; }
    if (!r || r.ok === false) note(L.codeMessage(r && r.code) + (r && r.field ? ' (' + r.field + ')' : ''));
    return r || { ok: false };
  }

  function btnc(cls, label, onClick, disabled, title) {
    const b = btn(label, onClick, disabled, title);
    b.className = 'ap-btn ' + cls;
    return b;
  }
  const fuCfg = () => (st.status && st.status.config && st.status.config.followUp) || {};

  // ── Header, KPI tiles, tabs (Part C) ────────────────────────────────────
  function renderHeader() {
    const s = st.status;
    const pill = L.modePill(s);
    parts.pill.className = pill.className;
    parts.pill.textContent = pill.label;
    const meta = part('meta');
    clear(meta);
    const hm = L.headerMeta(s, st.board, Date.now());
    for (const [k, v] of [['Last run', hm.lastRun], ['Next run', hm.nextRun], ['Watching', hm.watched]]) {
      const i = el('span', 'ap-meta-item', k);
      i.appendChild(el('b', null, v));
      meta.appendChild(i);
    }
    const box = part('headActions');
    clear(box);
    const ok = !!(s && s.ok !== false);
    const paused = ok && s.runState === 'paused';
    box.appendChild(btn(paused ? 'Resume' : 'Pause', () => control(paused ? 'resume' : 'pause'),
      !ok || !s.enabled || (!paused && s.runState !== 'running')));
    const rb = L.runButtons(s);
    box.appendChild(btnc('ap-btn--primary', 'Run now', () => control('run-now'), rb.runNowDisabled, rb.harnessHint));
    const gear = btnc('ap-btn--icon', '⚙', () => openSettings(!st.settings));
    gear.setAttribute('aria-label', 'Settings');
    gear.setAttribute('title', 'Settings');
    box.appendChild(gear);
  }

  function renderKpis() {
    const box = part('kpis');
    clear(box);
    for (const t of L.kpiTiles(st.board, st.status, Date.now())) {
      const b = el('button', 'ap-kpi ap-kpi--' + t.tone);
      b.type = 'button';
      b.setAttribute('data-tile', t.key);
      const active = st.tab === t.link.tab && (t.link.sub || '') === st.sub && (t.link.sub || t.key === st.tab);
      b.setAttribute('aria-current', active ? 'true' : 'false');
      b.appendChild(el('div', 'ap-kpi-val', t.value));
      b.appendChild(el('div', 'ap-kpi-lbl', t.label));
      b.appendChild(el('div', 'ap-kpi-sub', t.sub));
      b.addEventListener('click', () => selectTab(t.link.tab, t.link.sub || ''));
      box.appendChild(b);
    }
  }

  function selectTab(tab, sub) {
    st.tab = tab;
    st.sub = sub || '';
    renderTabs();
    renderKpis();
    renderLists();
  }

  function renderTabs() {
    for (const [key] of L.TABS) {
      const on = st.tab === key;
      parts.tabBtns[key].btn.setAttribute('aria-selected', on ? 'true' : 'false');
      parts.panels[key].style.display = on ? 'flex' : 'none';
    }
    const chip = part('chip');
    clear(chip);
    if (st.sub && L.SUB_FILTERS[st.sub]) {
      chip.style.display = '';
      chip.appendChild(el('span', null, 'Filter: ' + L.SUB_FILTERS[st.sub]));
      const x = el('button', null, '✕');
      x.type = 'button';
      x.setAttribute('aria-label', 'Clear filter');
      x.addEventListener('click', () => selectTab(st.tab, ''));
      chip.appendChild(x);
    } else chip.style.display = 'none';
  }

  // null | 'off' | 'unavailable'
  function boardProblem() {
    const b = st.board;
    if (!b) return 'loading';
    if (b.ok === false) return 'unavailable';
    if (b.enabled === false) return 'off';
    return null;
  }
  function emptyBox(list, text) { list.appendChild(el('div', 'ap-empty', text)); }
  function boardEmpty(list) {
    const p = boardProblem();
    if (!p) return false;
    emptyBox(list, p === 'off' ? 'Follow-ups are off. Turn them on in ⚙ Settings.'
      : (p === 'loading' ? 'Loading…' : 'Follow-up data unavailable (' + L.codeMessage(st.board && st.board.code) + ') — retrying on the next refresh.'));
    return true;
  }

  function renderLists() {
    const now = Date.now();
    const cfg = fuCfg();
    const needs = L.needsYouEntries(st.board);
    const staged = L.stagedEntries(st.board);
    const card = ({ row, gate }) => L.cardModel(row, gate, { cfg, fleetRow: fleetRowOf(row ? row.unit_id : gate && gate.unit), now });
    const q = st.q;
    const counts = { needs: needs.length, staged: staged.length, watching: null, activity: null };

    const nl = part('needsList');
    clear(nl);
    if (!boardEmpty(nl)) {
      const cards = needs.map(card).filter((c) => L.matchesQuery(c.search, q));
      if (!cards.length) emptyBox(nl, q ? 'No Needs You items match “' + q + '”.' : 'Nothing needs you right now. Dealer questions and repair-complete flags show up here.');
      for (const c of cards) nl.appendChild(renderCard(c, { unit: c.unit, caseId: null }));
    }
    const sl = part('stagedList');
    clear(sl);
    if (!boardEmpty(sl)) {
      const cards = staged.map(card).filter((c) => L.matchesQuery(c.search, q));
      if (!cards.length) emptyBox(sl, q ? 'No staged items match “' + q + '”.' : 'Nothing is staged for approval.');
      for (const c of cards) sl.appendChild(renderCard(c, { unit: c.unit, caseId: null }));
    }
    const wl = part('watchList');
    clear(wl);
    if (!boardEmpty(wl)) {
      const groups = L.watchGroups(st.board, { sub: st.sub, q, now, staleHours: cfg.staleHours });
      counts.watching = groups.reduce((n, g) => n + g.rows.length, 0);
      if (!groups.length) emptyBox(wl, q || st.sub ? 'No watched units match.' : 'No off-site units are being watched yet.');
      for (const g of groups) wl.appendChild(renderGroup(g));
    }
    const al = part('activityList');
    clear(al);
    if (!boardEmpty(al)) {
      const rows = L.activityRows(st.board, { sub: st.sub, q, now });
      counts.activity = rows.length;
      if (!rows.length) emptyBox(al, st.sub === 'sent' ? 'Nothing was sent today.' : 'No activity in the last 7 days.');
      else {
        const box = el('div', 'ap-group');
        for (const r of rows.slice(0, 300)) {
          const line = el('div', 'ap-arow');
          line.appendChild(el('span', 'ap-arow-time', r.time));
          line.appendChild(el('span', null)).appendChild(el('span', 'ap-badge ap-badge--' + r.tone, r.verb));
          line.appendChild(el('b', null, r.unit));
          line.appendChild(el('span', null, r.what));
          line.appendChild(el('span', 'ap-arow-why', r.why));
          box.appendChild(line);
        }
        al.appendChild(box);
      }
    }
    for (const [key] of L.TABS) {
      const n = counts[key];
      parts.tabBtns[key].count.textContent = n == null || boardProblem() ? '' : String(n);
      parts.tabBtns[key].count.style.display = n == null || boardProblem() ? 'none' : '';
    }
  }

  function renderGroup(g) {
    const box = el('div', 'ap-group');
    box.setAttribute('data-stage', g.label);
    const h = box.appendChild(el('div', 'ap-group-head', g.label));
    h.appendChild(el('span', 'ap-count', String(g.rows.length)));
    for (const r of g.rows) {
      const row = el('div', 'ap-wrow');
      row.setAttribute('data-unit', r.unit);
      const a = row.appendChild(el('div', 'ap-wrow-unit'));
      a.appendChild(el('b', null, r.unit));
      if (r.dealer) a.appendChild(el('div', 'ap-wrow-sub', r.dealer));
      const mid = row.appendChild(el('div'));
      mid.appendChild(el('div', null, r.line));
      if (r.component) mid.appendChild(el('div', 'ap-wrow-sub', r.component));
      const chips = row.appendChild(el('div', 'ap-wrow-chips'));
      if (r.daysDown) chips.appendChild(el('span', 'ap-mini', r.daysDown));
      if (r.etr) chips.appendChild(el('span', 'ap-mini' + (r.etrMissed ? ' ap-mini--bad' : ''), r.etr));
      if (r.parts) chips.appendChild(el('span', 'ap-mini', r.parts));
      if (r.stale) chips.appendChild(el('span', 'ap-mini ap-mini--warn', 'Stale'));
      if (r.caseId) chips.appendChild(btnc('ap-btn--ghost', 'Open case', () => openCase(r.caseId, 0)));
      box.appendChild(row);
    }
    return box;
  }

  // One card (Needs You, Staged and the drawers' follow-up block). ctx: { unit, caseId|null }.
  function renderCard(c, ctx) {
    const card = el('div', 'ap-card ap-card--' + c.kind.key);
    card.setAttribute('data-followup', c.id);
    card.setAttribute('data-kind', c.kind.key);
    const top = card.appendChild(el('div', 'ap-card-top'));
    top.appendChild(el('span', 'ap-kind', c.kind.tag));
    for (const t of c.tags) top.appendChild(el('span', 'ap-tag ap-tag--' + t.tone, t.label));
    if (c.staged) top.appendChild(el('span', 'ap-card-time', c.staged));
    // Quick verify badge (matched by follow-up id; no entry = no badge).
    const vb = badgeForRef(st.verifyEntries, c.id);
    if (vb) top.appendChild(el('span', vb.cls, vb.text));
    const head = card.appendChild(el('div', 'ap-card-head'));
    head.appendChild(el('span', 'ap-card-unit', c.unit));
    const facts = head.appendChild(el('div', 'ap-card-facts'));
    for (const x of [c.dealer, c.component, c.daysDown]) if (x) facts.appendChild(el('span', null, x));
    if (c.recipient) {
      const to = card.appendChild(el('div', 'ap-card-to', 'Suggested recipient: '));
      to.appendChild(el('b', null, c.recipient));
    }
    if (c.label) card.appendChild(el('div', 'ap-note', c.label));
    let text = c.text;
    if (c.preview && c.item) {
      try { text = renderFollowUpText(c.template, c.item.item.facts, {}, sendOpts(c.item)); } catch (_) { text = ''; }
    }
    card.appendChild(el('div', 'ap-text-lbl', c.textLabel));
    card.appendChild(el('pre', 'ap-card-text', text || '(no text)'));
    card.appendChild(el('div', 'ap-why-title', 'Why this'));
    const ul = card.appendChild(el('ul', 'ap-why'));
    for (const w of c.why) ul.appendChild(el('li', null, w));
    if (c.sources.length) {
      const src = card.appendChild(el('div', 'ap-sources', 'Sources:'));
      for (const s of c.sources) {
        if (s.url) {
          const a = el('button', 'ap-link', s.label);
          a.type = 'button';
          a.setAttribute('title', s.url);
          a.addEventListener('click', () => { if (/^https:\/\//i.test(s.url)) { try { openUrl(s.url); } catch (_) {} } });
          src.appendChild(a);
        } else src.appendChild(el('span', 'ap-ref', s.label));
      }
    }
    const act = card.appendChild(el('div', 'ap-card-actions'));
    const m = c.item;
    const b = c.buttons;
    if (m && !c.shadow) {
      if (b.decisiv) act.appendChild(btnc('ap-btn--primary ap-act', 'Open Decisiv reply', () => openFollowUp(m, ctx)));
      if (b.dtna) act.appendChild(btnc('ap-btn--primary ap-act', 'Open Post to DTNA', () => openFollowUp(m, ctx)));
      if (b.relay) act.appendChild(btnc('ap-btn--primary ap-act', 'Open Relay comment', () => openFollowUp(m, ctx)));
      // MCS HVE: Approve opens the pre-targeted, drafted escalation; the DM goes out after the write is sent.
      // The DM-only button stays beside it (retry, or an escalation done elsewhere).
      if (b.escalate) act.appendChild(btnc('ap-btn--primary ap-act', 'Approve: open MCS HVE escalation', () => approveHve(m, ctx)));
      if (b.mcs) { const mb = btnc(b.escalate ? 'ap-act' : 'ap-btn--primary ap-act', 'Send to MCS Buddy', () => sendMcs(m, mb)); act.appendChild(mb); }
    }
    if (b.answer) act.appendChild(btnc('ap-btn--primary ap-act', 'Answer', () => answer(c)));
    if (b.openCase) act.appendChild(btnc('ap-act', 'Open case', () => openCase(c.caseId, 0)));
    if (m && !c.shadow && b.dismiss) {
      const ni = el('input', 'ap-input');
      ni.setAttribute('placeholder', 'Dismiss note (optional)');
      ni.setAttribute('aria-label', 'Dismiss note');
      ni.setAttribute('maxlength', '500');
      act.appendChild(ni);
      act.appendChild(btnc('ap-act', 'Dismiss', () => dismissFollowUp(m, ctx, ni.value)));
    }
    act.appendChild(el('span', 'ap-spacer'));
    const det = el('div', 'ap-details');
    det.style.display = 'none';
    const tog = btnc('ap-btn--ghost', '⋯ Details', () => {
      const open = !st.details.has(c.id);
      if (open) st.details.add(c.id); else st.details.delete(c.id);
      fillDetails(det, c, open, tog);
    });
    tog.setAttribute('aria-expanded', 'false');
    act.appendChild(tog);
    card.appendChild(det);
    if (st.details.has(c.id)) fillDetails(det, c, true, tog);
    return card;
  }
  // Raw values only after ⋯ Details is clicked.
  function fillDetails(det, c, open, tog) {
    clear(det);
    tog.setAttribute('aria-expanded', open ? 'true' : 'false');
    det.style.display = open ? '' : 'none';
    if (!open) return;
    for (const [k, v] of c.details()) { det.appendChild(el('div', null, k)); det.appendChild(el('div', null, v)); }
  }

  // Answer a dealer question: the unit's portal modal with no prefill.
  async function answer(c) {
    const row = fleetRowOf(c.unit);
    if (!row) { toast.show('warn', 'Unit ' + c.unit + ' is not in the loaded fleet data. Try again after the next sync.'); return; }
    const od = { modal, toast };
    try {
      if (c.refMode === 'dtna' && DTNA_CASE_ID_RE.test(c.dtnaCaseId)) await openDtnaComment(row, { caseId: c.dtnaCaseId }, od, {});
      else if (c.refMode === 'dealer') await openDecisivReply(row, null, od);
      else await openComment(row, row.workRequestId, od, {});
    } catch (e) { toast.show('error', 'Could not open: ' + ((e && e.message) || 'unknown')); }
  }

  async function refreshBoard() {
    const seq = ++st.boardSeq;
    let r;
    if (typeof api.followups !== 'function') r = { ok: false, code: 'UNAVAILABLE' };
    else { try { r = await api.followups(); } catch (_) { r = { ok: false, code: 'INTERNAL' }; } }
    if (seq !== st.boardSeq) return;   // a newer refresh already answered
    st.board = r || { ok: false, code: 'UNAVAILABLE' };
    try {
      const vl = (typeof deps.verifyLog === 'function') ? deps.verifyLog : (typeof window !== 'undefined' && window.ai && typeof window.ai.verifyLog === 'function' ? window.ai.verifyLog : null);
      const vr = vl ? await vl({ source: 'autopilot-followup', limit: 100 }) : null;
      st.verifyEntries = (vr && vr.ok && Array.isArray(vr.entries)) ? vr.entries : [];
    } catch (_) { st.verifyEntries = []; }
    if (seq !== st.boardSeq) return;
    renderHeader();
    renderKpis();
    renderLists();
  }

  // ── ⚙ settings drawer (Part C) ──────────────────────────────────────────
  function openSettings(open) {
    st.settings = !!open;
    if (st.settings && st.drawer) { st.drawer = null; renderDrawer(); }
    parts.settings.style.display = st.settings ? 'flex' : 'none';
    if (st.settings) renderSettings();
  }

  async function saveSetting(errKey, patch) {
    let r;
    try { r = await api.setConfig(patch); } catch (_) { r = { ok: false, code: 'INTERNAL' }; }
    r = r || { ok: false, code: 'UNAVAILABLE' };
    if (r.ok) {
      delete st.fieldErr[errKey];
      await refreshStatus();
      refreshBoard();
    } else {
      // Recoverable: inline message; the re-render shows the stored value again.
      st.fieldErr[errKey] = L.saveErrorText(r);
      renderSettings();
    }
    return r;
  }

  function sgroup(box, title, help) {
    const g = box.appendChild(el('div', 'ap-sgroup'));
    g.appendChild(el('div', 'ap-sgroup-title', title));
    if (help) g.appendChild(el('div', 'ap-sgroup-help', help));
    return g;
  }
  function srow(g, key, label, help) {
    const r = g.appendChild(el('div', 'ap-srow'));
    r.setAttribute('data-setting', key);
    r.appendChild(el('div', 'ap-srow-lbl', label));
    const ctl = r.appendChild(el('div', 'ap-srow-ctl'));
    if (help) r.appendChild(el('div', 'ap-srow-help', help));
    const err = r.appendChild(el('div', 'ap-field-err', st.fieldErr[key] || ''));
    err.style.display = st.fieldErr[key] ? '' : 'none';
    const setErr = (msg) => { err.textContent = msg || ''; err.style.display = msg ? '' : 'none'; };
    return { ctl, setErr };
  }
  function sw(key, on, patchFor, disabled) {
    const b = el('button', 'ap-switch');
    b.type = 'button';
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.setAttribute('data-switch', key);
    if (disabled) b.disabled = true;
    b.addEventListener('click', () => { if (!b.disabled) saveSetting(key, patchFor(!on)); });
    return b;
  }
  function seg(key, options, current, patchFor) {
    const s = el('div', 'ap-seg');
    s.setAttribute('role', 'group');
    s.setAttribute('data-seg', key);
    for (const o of options) {
      const b = el('button', null, o.label);
      b.type = 'button';
      b.setAttribute('data-mode', o.value);
      b.setAttribute('aria-pressed', o.value === current ? 'true' : 'false');
      if (o.title) b.setAttribute('title', o.title);
      if (o.locked) b.disabled = true;
      // The renderer is not the trust boundary: a forced click still goes to main, which refuses a locked Auto.
      b.addEventListener('click', () => { if (o.value !== current) saveSetting(key, patchFor(o.value)); });
      s.appendChild(b);
    }
    return s;
  }

  function renderSettings() {
    const box = part('settingsBody');
    if (!box) return;
    clear(box);
    const s = st.status;
    if (!s || s.ok === false) { box.appendChild(el('div', 'ap-empty', 'Status unavailable.')); return; }
    const fu = fuCfg();
    const meta = s.followUpMeta || {};

    const g1 = sgroup(box, 'Autopilot');
    let r = srow(g1, 'enabled', 'Autopilot on', 'Master switch. Off stops every check; nothing runs.');
    r.ctl.appendChild(sw('enabled', !!s.enabled, (v) => ({ enabled: v })));
    r = srow(g1, 'followUp.enabled', 'Vendor follow-ups on', 'Stage dealer follow-ups, Relay updates and Just Me DMs.');
    r.ctl.appendChild(sw('followUp.enabled', fu.enabled !== false, (v) => ({ followUp: { enabled: v } })));
    r = srow(g1, 'followUp.shadow', 'Mode', 'Shadow records what it would stage; Approval stages items for you to approve.');
    r.ctl.appendChild(seg('followUp.shadow', [{ value: 'shadow', label: 'Shadow' }, { value: 'approval', label: 'Approval' }],
      fu.shadow ? 'shadow' : 'approval', (v) => ({ followUp: { shadow: v === 'shadow' } })));

    const g2 = sgroup(box, 'Actions', 'Off: never. Shadow: record only. Approve: staged for your approval. Auto: sends on its own (🔒 = not enabled yet).');
    for (const a of L.actionModeRows(s)) {
      const key = 'followUp.actions.' + a.action + '.mode';
      const rr = srow(g2, key, a.label);
      rr.ctl.appendChild(seg(key, a.segments.map((x) => ({ value: x.mode, label: x.label, title: x.title, locked: x.locked })), a.mode,
        (v) => ({ followUp: { actions: { [a.action]: { mode: v } } } })));
    }

    const g3 = sgroup(box, 'Rules');
    for (const [key, label, unit, help] of L.SETTINGS_RULES) {
      const rr = srow(g3, key, label, help);
      const rng = L.settingsRange(key, meta);
      const i = el('input', 'ap-input');
      i.type = 'number';
      i.setAttribute('aria-label', label);
      i.setAttribute('data-rule', key);
      if (rng) { i.setAttribute('min', String(rng.min)); i.setAttribute('max', String(rng.max)); }
      const cur = L.settingsValue(key, s);
      i.value = cur == null ? '' : String(cur);
      if (st.fieldErr[key]) i.classList.add('ap-invalid');
      i.addEventListener('change', () => {
        const p = L.settingsPatch(key, i.value, meta);
        if (!p.ok) { rr.setErr(p.error); i.classList.add('ap-invalid'); return; }
        i.classList.remove('ap-invalid');
        rr.setErr('');
        if (String(cur) !== String(parseInt(i.value, 10))) saveSetting(key, p.patch);
      });
      rr.ctl.appendChild(i);
      rr.ctl.appendChild(el('span', 'ap-unit', unit + (rng ? ' (' + rng.min + '–' + rng.max + ')' : '')));
    }
    const bh = fu.businessHours || {};
    const bhKey = 'followUp.businessHours';
    const saveBh = (change, setErr) => {
      const p = L.businessHoursPatch(bh, change);
      if (!p.ok) { setErr(p.error); return; }
      saveSetting(bhKey, p.patch);
    };
    const rb = srow(g3, bhKey, 'Business hours only', 'Stage dealer requests only inside these hours.');
    rb.ctl.appendChild(sw(bhKey + '.enabled', bh.enabled === true, (v) => L.businessHoursPatch(bh, { enabled: v }).patch || {}));
    const rh = srow(g3, bhKey + '.hours', 'Hours');
    const hourSel = (which) => {
      const sel = el('select', 'ap-input');
      sel.setAttribute('aria-label', which === 'start' ? 'Business hours start' : 'Business hours end');
      sel.setAttribute('data-bh', which);
      for (let h = 0; h <= 23; h++) { const o = el('option', null, String(h).padStart(2, '0') + ':00'); o.value = String(h); sel.appendChild(o); }
      sel.value = String(bh[which] == null ? '' : bh[which]);
      sel.addEventListener('change', () => saveBh({ [which]: parseInt(sel.value, 10) }, rh.setErr));
      return sel;
    };
    rh.ctl.appendChild(hourSel('start'));
    rh.ctl.appendChild(el('span', 'ap-note', 'to'));
    rh.ctl.appendChild(hourSel('end'));
    const rd = srow(g3, bhKey + '.days', 'Days');
    const days = el('div', 'ap-days');
    const curDays = Array.isArray(bh.days) ? bh.days : [];
    L.WEEKDAYS.forEach((name, d) => {
      const b = el('button', 'ap-day', name);
      b.type = 'button';
      b.setAttribute('aria-pressed', curDays.includes(d) ? 'true' : 'false');
      b.addEventListener('click', () => saveBh({ days: curDays.includes(d) ? curDays.filter((x) => x !== d) : curDays.concat([d]) }, rd.setErr));
      days.appendChild(b);
    });
    rd.ctl.appendChild(days);

    const g4 = sgroup(box, 'Message style');
    r = srow(g4, 'followUp.linksBlock', 'Links block', 'End each message with the REF line (case / RO).');
    r.ctl.appendChild(sw('followUp.linksBlock', fu.linksBlock !== false, (v) => ({ followUp: { linksBlock: v } })));
    r = srow(g4, 'followUp.repeatRequestLine', '2nd-request line', 'Add "2ND REQUEST - LAST ASKED MM/DD" on a repeat ask.');
    r.ctl.appendChild(sw('followUp.repeatRequestLine', fu.repeatRequestLine !== false, (v) => ({ followUp: { repeatRequestLine: v } })));

    const g5 = sgroup(box, 'Scope');
    r = srow(g5, 'followUp.scope', 'Follow up on', 'All down units also includes units the AI flagged for a vendor follow-up.');
    r.ctl.appendChild(seg('followUp.scope', [{ value: 'offsite', label: 'Off-site units' }, { value: 'all', label: 'All down units' }],
      fu.scope === 'all' ? 'all' : 'offsite', (v) => ({ followUp: { scope: v } })));

    const g6 = sgroup(box, 'Just Me DM channel', 'Read-only. Detected from Slack; dealer questions are sent here.');
    g6.appendChild(el('div', 'ap-readonly', L.justMeText(s)));
  }

  // ── Banners ─────────────────────────────────────────────────────────────
  function renderBanners() {
    const box = part('banners');
    clear(box);
    const s = st.status;
    box.appendChild(banner('info', L.modeBannerText(s)));
    if (st.message) box.appendChild(banner('warn', st.message));
    if (!s) return;
    if (s.ok === false) { box.appendChild(banner('bad', L.codeMessage(s.code))); return; }
    if (!s.enabled) { box.appendChild(banner('warn', 'Autopilot is off.')); return; }
    const sb = L.supervisorBanner(s, { restartPending: st.restartPending });
    if (sb) {
      const b = banner('warn', sb.text);
      b.appendChild(btn(sb.buttonLabel, enableSupervisor, sb.buttonDisabled));
      box.appendChild(b);
    }
    if (s.degraded) box.appendChild(banner('bad', 'Degraded: ' + String(s.degraded)));
    const a = s.auth || {};
    const authIssues = [];
    if (a.midway && a.midway !== 'HEALTHY') authIssues.push('Midway ' + String(a.midway));
    if (a.aperia && a.aperia.actionNeeded) authIssues.push('Aperia sign-in needed');
    if (authIssues.length) box.appendChild(banner('warn', 'Auth: ' + authIssues.join(', ') + '. Autopilot keeps using cached data.'));
    const nf = L.unitsNotInFleetText(s);
    if (nf) box.appendChild(banner('info', nf));
    const rc = L.reconcileBanner(st.coverage);
    if (rc) box.appendChild(banner(rc.tone, rc.text));
    const sc = L.scopeBanner(st.coverage);
    if (sc) box.appendChild(banner(sc.tone, sc.text));
  }

  // ── Coverage (V2 §10.3) ─────────────────────────────────────────────────
  function followLink(link) {
    if (!link) return;
    if (link.view === 'units') {
      st.units.filter = { coverage: link.filter.coverage || '', eligibility: link.filter.eligibility || '' };
      st.units.offset = 0;
      renderUnitFilters();
      refreshUnits();
      return;
    }
    for (const k of Object.keys(st.filter)) st.filter[k] = k === 'aiPending' ? false : '';
    Object.assign(st.filter, link.filter);
    st.offset = 0;
    renderFilters();
    refreshCases();
  }

  function renderCoverage() {
    const box = part('coverage');
    clear(box);
    const tiles = L.coverageTiles(st.coverage);
    if (!tiles.length) { box.appendChild(el('div', 'ap-note', 'Coverage not available.')); }
    for (const x of tiles) {
      const t = el('div', 'ap-tile' + (x.link ? ' ap-click' : ''));
      t.setAttribute('data-tile', x.key);
      t.appendChild(el('div', 'ap-tile-val', x.value));
      t.appendChild(el('div', 'ap-tile-lbl', x.label));
      if (x.link) t.addEventListener('click', () => followLink(x.link));
      box.appendChild(t);
    }
    const src = part('sources');
    clear(src);
    const rows = L.sourceRows(st.coverage, st.status && st.status.auth);
    if (!rows.length) return;
    const t = el('table', 'ap-table');
    const h = el('tr');
    for (const x of ['Source (24 h)', 'OK', 'Not warm', 'Auth', 'Cache only', 'Rate limited', 'Sign-in state']) h.appendChild(el('th', null, x));
    t.appendChild(h);
    for (const r of rows) {
      const tr = el('tr');
      for (const k of ['source', 'ok', 'not_warm', 'auth', 'cache_only', 'rate_limited', 'authState']) tr.appendChild(el('td', null, r[k]));
      t.appendChild(tr);
    }
    src.appendChild(t);
  }

  // ── Units (V2) ──────────────────────────────────────────────────────────
  function renderUnitFilters() {
    const box = part('unitFilters');
    clear(box);
    const sel = (key, label, options) => {
      const s = el('select', 'ap-input');
      s.setAttribute('aria-label', label);
      const o0 = el('option', null, label); o0.value = ''; s.appendChild(o0);
      for (const v of options) { const o = el('option', null, v.replace(/_/g, ' ').toLowerCase()); o.value = v; s.appendChild(o); }
      s.value = st.units.filter[key];
      s.addEventListener('change', () => { st.units.filter[key] = s.value; st.units.offset = 0; refreshUnits(); });
      return s;
    };
    box.appendChild(sel('coverage', 'All coverage', L.UNIT_COVERAGES));
    box.appendChild(sel('eligibility', 'All classes', L.ELIGIBILITY_CLASSES));
    box.appendChild(check('Vendor follow-up pending', st.units.filter.followUp, (v) => { st.units.filter.followUp = v; st.units.offset = 0; refreshUnits(); }));
  }

  function renderUnits() {
    const body = part('units');
    clear(body);
    const items = st.units.items || [];
    if (!items.length) { const tr = el('tr'); const td = el('td', 'ap-note', 'No units.'); td.setAttribute('colspan', String(UNIT_COLUMNS.length)); tr.appendChild(td); body.appendChild(tr); }
    for (const u of items) {
      const m = L.unitRow(u);
      const tr = el('tr');
      tr.appendChild(el('td', null, m.unit));
      tr.appendChild(el('td', null, m.equipmentClass || m.eligibility));
      tr.appendChild(el('td', null, m.coverage + (m.reason ? ' — ' + m.reason : '')));
      tr.appendChild(el('td', null, m.domicile));
      tr.appendChild(el('td', null, m.operator));
      tr.appendChild(el('td', null, m.owner));
      const td = el('td');
      if (m.caseId) td.appendChild(btn('Open case', () => openCase(m.caseId, 0)));
      if (Array.isArray(u.followUps) && u.followUps.length) td.appendChild(btn('Follow-up', () => openUnitFollowUp(u)));
      tr.appendChild(td);
      body.appendChild(tr);
    }
    const pager = part('unitPager');
    clear(pager);
    const total = st.units.total || 0;
    const off = st.units.offset;
    pager.appendChild(el('span', 'ap-note', total ? (off + 1) + '–' + Math.min(total, off + PAGE) + ' of ' + total : '0 units'));
    pager.appendChild(btn('Previous', () => { st.units.offset = Math.max(0, off - PAGE); refreshUnits(); }, off === 0));
    pager.appendChild(btn('Next', () => { st.units.offset = off + PAGE; refreshUnits(); }, off + PAGE >= total));
  }

  async function refreshUnits() {
    if (typeof api.units !== 'function') return;
    const f = { limit: PAGE, offset: st.units.offset };
    for (const k of ['coverage', 'eligibility']) if (st.units.filter[k]) f[k] = st.units.filter[k];
    if (st.units.filter.followUp === true) f.followUp = true;
    const r = await call(api.units(f));
    st.units.items = r && r.ok ? r.items || [] : [];
    st.units.total = r && r.ok ? r.total || 0 : 0;
    renderUnits();
  }

  // ── Vendor follow-up (shared by the case drawer and the unit panel) ─────
  function openUnitFollowUp(u) {
    st.drawer = { unitPanel: { unit: String(u.unit_id || ''), followUps: u.followUps || [], followUpGate: u.followUpGate || null } };
    if (st.settings) openSettings(false);
    renderDrawer();
  }

  function fleetRowOf(unit) {
    let rows = [];
    try { const s = appState.get(); rows = (s && s.fleet && Array.isArray(s.fleet.rows)) ? s.fleet.rows : []; } catch (_) { rows = []; }
    const key = String(unit || '').trim().toUpperCase();
    return rows.find((x) => x && String(x.equipmentId || '').trim().toUpperCase() === key) || null;
  }

  function renderOpts(item) {
    return { asks: item.asks, confirmAsks: item.confirmAsks, repeat: item.repeat, commitment: item.commitment, escalate: item.escalate };
  }
  // The one set of template options for both the card preview and the modal pre-fill (Part C invariant).
  function sendOpts(m) {
    const cfg = fuCfg();
    const o = Object.assign({ refMode: m.preview }, renderOpts(m.item), { maxAsks: cfg.maxAsks, linksBlock: cfg.linksBlock, repeatRequestLine: cfg.repeatRequestLine });
    if (m.action === 'arrivalDealerNote') o.arrival = true;
    return o;
  }

  // FEAT-5 item 8b: the row's Decisiv case id (else the item's ref / facts caseNo), digits only, for the roster read.
  function caseIdHintOf(row, item) {
    const ref = item && item.ref && typeof item.ref === 'object' ? item.ref : {};
    const facts = item && item.facts && typeof item.facts === 'object' ? item.facts : {};
    const v = [row && row.decisivCaseId, ref.caseNo, facts.caseNo].map((x) => String(x == null ? '' : x).trim()).find((x) => /^\d{1,15}$/.test(x));
    return v || '';
  }

  async function openFollowUp(m, ctx) {
    const row = fleetRowOf(m.unit || ctx.unit);
    if (!row) { toast.show('warn', 'Unit ' + (m.unit || ctx.unit) + ' is not in the loaded fleet data. Try again after the next sync.'); return; }
    const od = { modal, toast };
    try {
      if (m.action === 'updateRequest' || m.action === 'arrivalDealerNote') {
        const o = sendOpts(m);
        const followUp = Object.assign({}, m.item, { maxAsks: o.maxAsks, linksBlock: o.linksBlock, repeatRequestLine: o.repeatRequestLine });
        if (m.action === 'arrivalDealerNote') followUp.arrival = true;
        await openDecisivReply(row, null, od, { followUp, caseIdHint: caseIdHintOf(row, m.item) });
      } else if (m.action === 'offsiteUpdate') {
        await openComment(row, row.workRequestId, od, { initialTemplate: 'offsite-update', autoDraft: true, followUp: { followupId: m.id } });
      } else if (m.action === 'arrivalOffsiteUpdate') {
        const arrivedAt = m.item && m.item.facts && Number.isFinite(m.item.facts.arrivedAt) ? m.item.facts.arrivedAt : null;
        await openComment(row, row.workRequestId, od, { initialTemplate: 'offsite-update', autoDraft: true, followUp: { followupId: m.id, arrivedAt } });
      } else if (m.action === 'updateRequestRelay') {
        const initialText = renderFollowUpText(m.template, m.item.facts, {}, sendOpts(m));
        await openComment(row, row.workRequestId, od, { initialText });
      } else if (m.action === 'arrivalRequest') {
        // Item 7: one arrival request on the channel routeOf picked (m.preview is the item's ref.refMode).
        const o = sendOpts(m);
        if (m.preview === 'dealer') {
          await openDecisivReply(row, null, od, { followUp: Object.assign({}, m.item, { maxAsks: o.maxAsks, linksBlock: o.linksBlock, repeatRequestLine: o.repeatRequestLine }), caseIdHint: caseIdHintOf(row, m.item) });
        } else if (m.preview === 'relay') {
          await openComment(row, row.workRequestId, od, { initialText: renderFollowUpText(m.template, m.item.facts, {}, o) });
        } else if (m.preview === 'dtna') {
          const caseId = String((m.item.ref && m.item.ref.dtnaCaseId) || '');
          if (!DTNA_CASE_ID_RE.test(caseId)) { toast.show('warn', 'DTNA case id missing; pull DTNA for this unit'); return; }
          await openDtnaComment(row, { caseId }, od, { initialText: renderFollowUpText(m.template, m.item.facts, {}, o) });
        }
      } else if (m.action === 'towCheck') {
        // Tow overdue: a vendor-visible comment on the TOW WR (openCommentModal takes the WR id), not the primary.
        const wrId = String((m.item.ref && m.item.ref.wrId) || '');
        if (!wrId) { toast.show('warn', 'Tow work request id missing'); return; }
        const initialText = renderFollowUpText(m.template, m.item.facts, {}, sendOpts(m));
        await openComment(row, wrId, od, { initialText });
      } else if (m.action === 'dtnaUpdateRequest') {
        const caseId = String((m.item.ref && m.item.ref.dtnaCaseId) || '');
        if (!DTNA_CASE_ID_RE.test(caseId)) { toast.show('warn', 'DTNA case id missing; pull DTNA for this unit'); return; }
        const initialText = renderFollowUpText(m.template, m.item.facts, {}, sendOpts(m));
        await openDtnaComment(row, { caseId }, od, { initialText });
      }
    } catch (e) { toast.show('error', 'Could not open: ' + ((e && e.message) || 'unknown')); }
  }

  // MCS HVE: open the AAP escalation modal for the item's WR, pre-targeted at MCS High Value Estimate and drafted.
  // Nothing is sent here: the user submits, the write approval runs, and only a sent write triggers the one MCS DM.
  async function approveHve(m, ctx) {
    const row = fleetRowOf(m.unit || ctx.unit);
    if (!row) { toast.show('warn', 'Unit ' + (m.unit || ctx.unit) + ' is not in the loaded fleet data. Try again after the next sync.'); return; }
    const wrId = String((m.item && m.item.ref && m.item.ref.wrId) || '');
    if (!wrId) { toast.show('warn', 'Work request id missing'); return; }
    const ed = { modal, toast, bridge: win ? win.relayWrites : null, aapApi: win ? win.aapApi : null, confirm: (msg) => (win && typeof win.confirm === 'function' ? win.confirm(msg) : false), openUrl };
    try {
      await openEscalation(row, wrId, ed, { initialTarget: 'MCS_HIGH_VALUE_ESTIMATE', autoDraft: true, onSent: () => { sendMcs(m, null); } });
    } catch (e) { toast.show('error', 'Could not open: ' + ((e && e.message) || 'unknown')); }
  }

  // Item 9: the one Slack DM to the Contact Book MCS Buddy (main refuses with NO_MCS_BUDDY / MULTIPLE_MCS_BUDDIES).
  // The button stays disabled while the call runs, and after a DM that went out (main also refuses a second send).
  async function sendMcs(m, b) {
    if (typeof api.sendMcs !== 'function') { toast.show('warn', L.codeMessage('UNAVAILABLE')); return; }
    if (b) b.disabled = true;
    let r;
    try { r = await api.sendMcs(m.id); } catch (_) { r = { ok: false, code: 'INTERNAL' }; }
    if (b && !(r && (r.ok || r.sent))) b.disabled = false;
    if (!r || r.ok === false) { toast.show('warn', L.codeMessage(r && r.code)); return; }
    toast.show('success', 'Sent to MCS Buddy');
    refreshBoard();
  }

  async function dismissFollowUp(m, ctx, noteText) {
    const target = ctx.caseId || ('unit:' + String(m.unit || ctx.unit).trim().toUpperCase());
    const res = await call(api.review(target, 'dismiss-followup:' + m.action, noteText ? noteText.slice(0, 500) : undefined));
    if (!res.ok) return;
    note('');
    if (ctx.caseId) { await openCase(ctx.caseId, 0); refreshCases(); }
    else if (st.drawer && st.drawer.unitPanel) {
      await refreshUnits();
      const u = (st.units.items || []).find((x) => String(x.unit_id || '') === ctx.unit);
      st.drawer = { unitPanel: { unit: ctx.unit, followUps: u ? u.followUps || [] : [], followUpGate: u ? u.followUpGate || null : ctx.followUpGate } };
      renderDrawer();
    }
    refreshBoard();
    refreshStatus();
  }

  // ctx: { unit, caseId|null, followUps, followUpGate }. The items render with the board's card component.
  function renderFollowUpBlock(d, ctx) {
    d.appendChild(el('h4', null, L.FOLLOW_UP_BLOCK_TITLE));
    const gate = ctx.followUpGate || null;
    const items = L.followUpItems(ctx.followUps);
    if (!gate) d.appendChild(el('div', 'ap-note', L.FOLLOW_UP_NOT_EVALUATED));
    else d.appendChild(el('div', 'ap-note', 'Autopilot: ' + L.gateSentence(gate.gate || 'STAGED') + '.'));
    const firstFacts = items.length && items[0].item ? items[0].item.facts : null;
    const wl = L.watchLine(gate, firstFacts);
    if (wl) d.appendChild(el('div', null, wl));
    if (!items.length) { d.appendChild(el('div', 'ap-note', 'No follow-up items.')); return; }
    const list = d.appendChild(el('div', 'ap-panel'));
    for (const m of items) {
      const c = L.cardModel(m.item, gate ? Object.assign({ unit: ctx.unit }, gate) : null, { cfg: fuCfg(), fleetRow: fleetRowOf(ctx.unit), now: Date.now() });
      // The case drawer is already open; no "Open case" button on its own cards.
      if (ctx.caseId) c.buttons.openCase = false;
      list.appendChild(renderCard(c, ctx));
    }
  }

  function renderTiles() {
    const box = part('tiles');
    clear(box);
    const c = (st.status && st.status.counts) || null;
    const tile = (label, val) => { const t = el('div', 'ap-tile'); t.appendChild(el('div', 'ap-tile-val', val)); t.appendChild(el('div', 'ap-tile-lbl', label)); box.appendChild(t); };
    if (!c) { tile('Open cases', '—'); return; }
    tile('Open cases', c.open || 0);
    tile('ETC overdue', c.etaOverdue || 0);
    tile('Needs review', c.needsReview || 0);
    tile('Auth issues', c.auth || 0);
    for (const k of Object.keys(c.byState || {})) tile(L.stateBadge(k).label, c.byState[k]);
    for (const k of Object.keys(c.byDomicile || {})) tile('Domicile ' + k, c.byDomicile[k]);
  }

  // ── Cases ───────────────────────────────────────────────────────────────
  function renderFilters() {
    const box = part('filters');
    clear(box);
    const sel = (key, label, options) => {
      const s = el('select', 'ap-input');
      s.setAttribute('aria-label', label);
      const o0 = el('option', null, label); o0.value = ''; s.appendChild(o0);
      for (const v of options) { const o = el('option', null, v[1]); o.value = v[0]; s.appendChild(o); }
      s.value = st.filter[key];
      s.addEventListener('change', () => { st.filter[key] = s.value; st.offset = 0; refreshCases(); });
      return s;
    };
    const fm = L.filterModel(st.coverage);
    box.appendChild(sel('state', 'All states', Object.keys(L.STATE_BADGES).map((k) => [k, L.STATE_BADGES[k].label])));
    box.appendChild(sel('group', 'All groups', fm.groups));
    box.appendChild(sel('reason', 'All reasons', Object.keys(L.REASON_SENTENCES).map((k) => [k, k.replace(/_/g, ' ').toLowerCase()])));
    box.appendChild(sel('phase', 'All phases', fm.phases.map((p) => [p, p.replace(/_/g, ' ')])));
    box.appendChild(sel('tier', 'All tiers', fm.tiers));
    box.appendChild(sel('sort', 'Sort: priority', fm.sorts));
    const texts = {};
    const input = (key, placeholder, max, type) => {
      const i = el('input', 'ap-input');
      if (type) i.type = type;
      i.setAttribute('placeholder', placeholder);
      i.setAttribute('aria-label', placeholder);
      if (max) i.setAttribute('maxlength', String(max));
      i.value = st.filter[key] == null ? '' : String(st.filter[key]);
      texts[key] = i;
      box.appendChild(i);
    };
    // Domicile and SCAC come from the latest detection pass (no free typing) when a pass exists.
    if (fm.domicileOptions.length) box.appendChild(sel('domicile', 'All domiciles', fm.domicileOptions.map((d) => [d, d])));
    else input('domicile', 'Domicile', 10);
    if (fm.scacOptions.length) box.appendChild(sel('scac', 'All SCACs', fm.scacOptions.map((d) => [d, d])));
    input('q', 'Unit starts with…', 40);
    input('carrier', 'Carrier', 40);
    input('vendor', 'Vendor', 60);
    input('downtimeMin', 'Days down from', 0, 'number');
    input('downtimeMax', 'Days down to', 0, 'number');
    input('priorityMin', 'Priority at least', 0, 'number');
    box.appendChild(check('Not yet AI-investigated', st.filter.aiPending, (v) => { st.filter.aiPending = v; st.offset = 0; refreshCases(); }));
    box.appendChild(btn('Apply', () => {
      for (const k of Object.keys(texts)) st.filter[k] = texts[k].value.trim();
      st.offset = 0;
      refreshCases();
    }));
  }

  function renderCases() {
    const body = part('cases');
    clear(body);
    const items = st.cases.items || [];
    if (!items.length) {
      const tr = el('tr'); const td = el('td', 'ap-note', st.status && !st.status.enabled ? 'Autopilot is off.' : 'No cases.'); td.setAttribute('colspan', '8'); tr.appendChild(td); body.appendChild(tr);
    }
    for (const c of L.groupCasesForList(items)) {
      const m = L.caseRow(c);
      const tr = el('tr', 'ap-click');
      tr.setAttribute('data-case', m.caseId);
      tr.appendChild(el('td', null, m.unit));
      tr.appendChild(el('td', null, m.domicile));
      const tdS = el('td'); tdS.appendChild(el('span', m.state.className, m.state.label)); tr.appendChild(tdS);
      tr.appendChild(el('td', null, m.primaryReason));
      tr.appendChild(el('td', null, m.daysDown));
      tr.appendChild(el('td', null, m.etc));
      tr.appendChild(el('td', null, m.recheck));
      tr.appendChild(el('td', null, m.priority));
      tr.addEventListener('click', () => openCase(m.caseId, 0));
      body.appendChild(tr);
    }
    const pager = part('pager');
    clear(pager);
    const total = st.cases.total || 0;
    pager.appendChild(el('span', 'ap-note', total ? (st.offset + 1) + '–' + Math.min(total, st.offset + PAGE) + ' of ' + total : '0 cases'));
    pager.appendChild(btn('Previous', () => { st.offset = Math.max(0, st.offset - PAGE); refreshCases(); }, st.offset === 0));
    pager.appendChild(btn('Next', () => { st.offset += PAGE; refreshCases(); }, st.offset + PAGE >= total));
  }

  async function refreshCases() {
    const f = L.casesQuery(st.filter, { limit: PAGE, offset: st.offset });
    const r = await call(api.cases(f));
    st.cases = r && r.ok ? { items: r.items || [], total: r.total || 0 } : { items: [], total: 0 };
    renderCases();
  }

  // ── Case drawer ─────────────────────────────────────────────────────────
  async function openCase(caseId, eventsOffset) {
    const r = await call(api.getCase(caseId, { eventsOffset }));
    if (!r || !r.ok || !r.case) return;
    st.drawer = { caseId, eventsOffset, data: r };
    if (st.settings) openSettings(false);   // one drawer at a time
    renderDrawer();
  }

  function renderDrawer() {
    const d = part('drawer');
    clear(d);
    if (!st.drawer) { d.style.display = 'none'; return; }
    d.style.display = '';
    if (st.drawer.unitPanel) {
      const p = st.drawer.unitPanel;
      const uh = el('div', 'ap-row');
      uh.appendChild(el('strong', null, 'Unit ' + p.unit));
      uh.appendChild(btn('Close', () => { st.drawer = null; renderDrawer(); }));
      d.appendChild(uh);
      renderFollowUpBlock(d, { unit: p.unit, caseId: null, followUps: p.followUps, followUpGate: p.followUpGate });
      return;
    }
    const r = st.drawer.data;
    const c = r.case || {};
    const head = el('div', 'ap-row');
    head.appendChild(el('strong', null, 'Unit ' + String(c.unit_id || '')));
    const b = L.stateBadge(c.state); head.appendChild(el('span', b.className, b.label));
    const db = L.deepButton(c, st.status);
    head.appendChild(btn('Deep investigate', async () => {
      const res = await call(api.deepInvestigate(c.case_id));
      if (res.ok) { note(''); await openCase(c.case_id, 0); refreshCases(); refreshStatus(); }
    }, db.disabled || typeof api.deepInvestigate !== 'function', db.hint));
    head.appendChild(btn('Close', () => { st.drawer = null; renderDrawer(); }));
    d.appendChild(head);
    d.appendChild(kv([
      ['Domicile', String(c.domicile || '')], ['Days down', Number.isFinite(c.days_down) ? String(Math.floor(c.days_down)) : ''],
      ['Repair phase', String(c.repair_phase || '')], ['Responsible party', String(c.responsible_party || '')],
      ['Re-check', L.recheckLabel(c)], ['Review status', String(c.review_status || '')],
    ]));

    d.appendChild(el('h4', null, 'Detection reasons'));
    const rl = el('ul', 'ap-list');
    for (const x of Array.isArray(c.reasons) ? c.reasons : []) rl.appendChild(el('li', null, L.reasonSentence(x && x.code)));
    d.appendChild(rl);

    d.appendChild(el('h4', null, 'Why (decision history)'));
    const tl = el('ul', 'ap-list');
    for (const e of r.events || []) tl.appendChild(el('li', null, L.formatTime(e.at) + ' — ' + L.eventSentence(e)));
    d.appendChild(tl);
    const off = st.drawer.eventsOffset || 0;
    const evRow = el('div', 'ap-row');
    evRow.appendChild(el('span', 'ap-note', (r.eventsTotal || 0) + ' events'));
    evRow.appendChild(btn('Earlier page', () => openCase(st.drawer.caseId, Math.max(0, off - 500)), off === 0));
    evRow.appendChild(btn('Next page', () => openCase(st.drawer.caseId, off + 500), off + 500 >= (r.eventsTotal || 0)));
    d.appendChild(evRow);

    const run = (r.runs || [])[0] || null;
    d.appendChild(el('h4', null, 'Source plan'));
    const pt = el('table', 'ap-table');
    const pth = el('tr'); for (const h of ['Source', 'Status', 'Why']) pth.appendChild(el('th', null, h)); pt.appendChild(pth);
    for (const p of run && Array.isArray(run.plan) ? run.plan : []) {
      const tr = el('tr'); tr.appendChild(el('td', null, String(p.source || ''))); tr.appendChild(el('td', null, String(p.status || ''))); tr.appendChild(el('td', null, String(p.why || ''))); pt.appendChild(tr);
    }
    d.appendChild(pt);

    d.appendChild(el('h4', null, 'Evidence'));
    const et = el('table', 'ap-table');
    const eth = el('tr');
    for (const h of ['Source', 'Field', 'Value', 'Observed', 'Retrieved', 'Freshness', 'Confidence', 'Trust', 'Authority']) eth.appendChild(el('th', null, h));
    et.appendChild(eth);
    for (const row of L.evidenceRows(r.findings, r.conflicts)) {
      const tr = el('tr', row.conflict ? 'ap-conflict' : null);
      if (row.conflictGroup) tr.setAttribute('title', 'Conflict ' + row.conflictGroup);
      if (row.earlierRun) tr.setAttribute('title', 'Cited from earlier run ' + row.runId);
      for (const k of ['source', 'field', 'value', 'observed', 'retrieved', 'freshness', 'confidence', 'trust', 'authority']) {
        tr.appendChild(el('td', null, k === 'source' && row.earlierRun ? row.source + ' (earlier run)' : row[k]));
      }
      et.appendChild(tr);
    }
    d.appendChild(et);

    const findings = c.ai_findings || null;
    d.appendChild(el('h4', null, 'Findings' + (findings && findings.generatedBy ? ' (' + String(findings.generatedBy) + ')' : '')));
    if (findings && findings.summary) d.appendChild(el('div', null, String(findings.summary)));
    for (const sec of L.findingsSections(Object.assign({}, findings || {}, c.recommendation || {}), { followUpGate: r.followUpGate || null })) {
      const h = el('div', 'ap-row'); h.appendChild(el('strong', null, sec.title));
      if (sec.badge) h.appendChild(el('span', 'ap-approval', sec.badge));
      d.appendChild(h);
      const ul = el('ul', 'ap-list');
      if (!sec.items.length) ul.appendChild(el('li', 'ap-note', 'None'));
      for (const it of sec.items) {
        const li = el('li', null, it);
        if (sec.badge) li.appendChild(el('span', 'ap-approval', sec.badge));
        ul.appendChild(li);
      }
      d.appendChild(ul);
    }

    renderFollowUpBlock(d, { unit: String(c.unit_id || ''), caseId: c.case_id, followUps: r.followUps || [], followUpGate: r.followUpGate || null });

    renderTrace(d, r, c);

    d.appendChild(el('h4', null, 'Findings record'));
    d.appendChild(kv(r.record ? L.recordRows(r.record) : [['Record', 'No completed run yet.']]));

    d.appendChild(el('h4', null, 'Timeline proposals'));
    const props = L.proposalRows(r.proposals);
    const pl = el('ul', 'ap-list');
    if (!props.length) pl.appendChild(el('li', 'ap-note', 'None'));
    for (const p of props) {
      const li = el('li', null, (p.date ? p.date + ' — ' : '') + p.description + (p.source ? ' (' + p.source + ')' : ''));
      li.appendChild(el('span', 'ap-approval', p.badge));
      pl.appendChild(li);
    }
    d.appendChild(pl);

    d.appendChild(el('h4', null, 'Review'));
    const rb = L.reviewButtons(c.state);
    const noteIn = el('input', 'ap-input'); noteIn.setAttribute('placeholder', 'Note (optional)'); noteIn.setAttribute('maxlength', '500');
    const rr = el('div', 'ap-row');
    rr.appendChild(noteIn);
    const doReview = async (decision) => {
      const res = await call(api.review(c.case_id, decision, noteIn.value ? noteIn.value.slice(0, 500) : undefined));
      if (res.ok) { await openCase(c.case_id, 0); refreshCases(); refreshStatus(); }
    };
    rr.appendChild(btn('Acknowledge', () => doReview('acknowledge'), !rb.acknowledge));
    rr.appendChild(btn('Accept', () => doReview('accept'), !rb.accept));
    rr.appendChild(btn('Re-run', () => doReview('rerun'), !rb.rerun));
    d.appendChild(rr);
  }

  // Trace panel (V2 §10.3, AC-28): textContent only; untrusted text is set only when expanded.
  function renderTrace(d, r, c) {
    d.appendChild(el('h4', null, 'Investigation trace'));
    const byId = {};
    for (const f of Array.isArray(r.findings) ? r.findings : []) if (f && f.evidence_id) byId[f.evidence_id] = f;
    const rows = L.traceRows(r.steps, byId, { case: c, output: c.ai_findings || null, memory: r.memory });
    if (!rows.length) { d.appendChild(el('div', 'ap-note', 'No trace yet.')); return; }
    const box = el('div', 'ap-trace');
    for (const row of rows) {
      const line = el('div', 'ap-trace-row');
      const top = el('div', 'ap-row');
      if (row.turn) top.appendChild(el('span', 'ap-note', 'turn ' + row.turn));
      top.appendChild(el('strong', null, row.label));
      if (row.status) top.appendChild(el('span', row.status.className, row.status.label));
      if (row.marker) top.appendChild(el('span', 'ap-note', row.marker));
      if (row.ms) top.appendChild(el('span', 'ap-note', row.ms));
      line.appendChild(top);
      if (row.why) line.appendChild(el('div', 'ap-note', 'Why: ' + row.why));
      if (row.summary) line.appendChild(el('div', null, row.summary));
      if (row.text) line.appendChild(el('div', null, row.text));
      for (const v of row.values || []) line.appendChild(el('div', 'ap-note', v));
      if (row.chips && row.chips.length) {
        const chips = el('div', 'ap-row');
        for (const ch of row.chips) {
          const chip = el('span', 'ap-badge ap-badge--mute', ch.evidenceId);
          chip.setAttribute('title', ch.untrusted ? ch.collapsed : (ch.value || ch.source));
          chips.appendChild(chip);
          if (ch.untrusted) {
            const body = el('span', 'ap-note', ch.collapsed);
            chips.appendChild(body);
            chips.appendChild(btn('Expand', () => { body.textContent = ch.text; }));
          }
        }
        line.appendChild(chips);
      }
      for (const sec of row.sections || []) {
        if (!sec.items.length) continue;
        const h = el('div', 'ap-row'); h.appendChild(el('strong', null, sec.title));
        if (sec.badge) h.appendChild(el('span', 'ap-approval', sec.badge));
        line.appendChild(h);
        const ul = el('ul', 'ap-list');
        for (const it of sec.items) ul.appendChild(el('li', null, it));
        line.appendChild(ul);
      }
      if (row.nextReview) line.appendChild(el('div', 'ap-note', row.nextReview));
      if (row.items) {
        const ul = el('ul', 'ap-list');
        for (const it of row.items) ul.appendChild(el('li', null, it));
        line.appendChild(ul);
      }
      box.appendChild(line);
    }
    d.appendChild(box);
  }

  // ── Controls ────────────────────────────────────────────────────────────
  async function save(patch) {
    const r = await call(api.setConfig(patch));
    if (r.ok) { note(''); await refreshStatus(); }
    return r;
  }
  async function control(action) {
    const r = await call(api.control(action));
    if (r.ok) { note(''); await refreshStatus(); refreshCases(); }
    return r;
  }
  async function enableSupervisor() {
    const r = await call(api.control('enable-supervisor'));
    if (r.ok) { st.restartPending = true; renderBanners(); }
  }

  function check(label, checked, onChange, disabled, hint) {
    const row = el('label', 'ap-row');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = !!checked;
    if (disabled) cb.disabled = true;
    cb.addEventListener('change', () => onChange(cb.checked, cb));
    row.appendChild(cb);
    row.appendChild(el('span', null, label));
    if (hint) row.appendChild(el('span', 'ap-note', hint));
    return row;
  }

  function renderControls() {
    const box = part('controls');
    clear(box);
    const s = st.status;
    if (!s || s.ok === false) { box.appendChild(el('div', 'ap-note', 'Status unavailable.')); return; }
    const cfg = s.config || {};
    const rb = L.runButtons(s);
    // Autopilot on / Pause / Resume / Run now live in the header and the drawer's Autopilot group; Stop stays here.
    const row = el('div', 'ap-row');
    row.appendChild(el('span', 'ap-note', 'Run state: ' + String(s.runState || '')));
    row.appendChild(btn('Resume', () => control('resume'), !s.enabled || s.runState !== 'stopped'));
    row.appendChild(btn('Stop', () => control('stop'), s.runState === 'stopped'));
    if (rb.harnessHint) row.appendChild(el('span', 'ap-note', rb.harnessHint));
    box.appendChild(row);
    const fuLine = L.followUpStatusLine(s);
    if (fuLine) box.appendChild(el('div', 'ap-note', fuLine));
    const fuModes = L.followUpModesText(s);
    if (fuModes) box.appendChild(el('div', 'ap-note', fuModes));

    box.appendChild(el('div', 'ap-section-title', 'Features'));
    const feats = cfg.features || {};
    for (const k of Object.keys(L.FEATURE_LABELS)) {
      box.appendChild(check(L.FEATURE_LABELS[k], feats[k], (v) => save({ features: { [k]: v } }), false, k === 'liveReads' ? L.LIVE_READS_TEXT : ''));
    }

    box.appendChild(el('div', 'ap-section-title', 'Writes (locked off in V2)'));
    for (const k of Object.keys(L.WRITE_LABELS)) box.appendChild(check(L.WRITE_LABELS[k], false, () => {}, true, L.LOCKED_WRITE_TEXT));
    box.appendChild(el('div', 'ap-section-title', 'Protections (always on)'));
    const pl = el('ul', 'ap-list');
    for (const k of Object.keys(L.PROTECTION_LABELS)) pl.appendChild(el('li', null, L.PROTECTION_LABELS[k] + ': on (locked)'));
    box.appendChild(pl);

    box.appendChild(el('div', 'ap-section-title', 'Scope'));
    const sc = cfg.scope || {};
    const dom = el('input', 'ap-input'); dom.setAttribute('maxlength', '10'); dom.setAttribute('aria-label', 'Domicile'); dom.value = String(sc.domicile || '');
    const units = el('textarea', 'ap-input ap-textarea'); units.setAttribute('aria-label', 'Units'); units.value = (Array.isArray(sc.units) ? sc.units : []).join('\n');
    const dr = el('div', 'ap-row'); dr.appendChild(el('span', null, 'Domicile')); dr.appendChild(dom); box.appendChild(dr);
    box.appendChild(units);
    // V2: "Scope: Full fleet / Filter" writes scope.mode (replaces the V1 "All units" switch).
    const fleet = sc.mode ? sc.mode === 'fleet' : !!sc.allUnits;
    const mr = el('div', 'ap-row');
    mr.appendChild(el('span', null, 'Scope: ' + (fleet ? 'Full fleet' : 'Filter')));
    mr.appendChild(btn('Full fleet', () => {
      const n = s.scope && Number.isFinite(s.scope.fleetDown) ? s.scope.fleetDown : 0;
      const ok = win && typeof win.confirm === 'function' ? win.confirm(L.allUnitsConfirmText(n)) : false;
      if (ok) save({ scope: { mode: 'fleet' } });
    }, fleet));
    mr.appendChild(btn('Filter', () => save({ scope: { mode: 'filter' } }), !fleet));
    box.appendChild(mr);
    box.appendChild(btn('Save scope', () => save({ scope: { domicile: dom.value.trim().toUpperCase(), units: L.parseUnits(units.value) } })));
    box.appendChild(el('div', 'ap-note', 'Filter lists (used in Filter mode; a unit matches when it matches every non-empty list).'));
    const fl = sc.filter || {};
    const lists = {};
    for (const [k, label] of L.FILTER_LIST_KEYS) {
      const ta = el('textarea', 'ap-input ap-textarea');
      ta.setAttribute('aria-label', 'Filter ' + label);
      ta.setAttribute('placeholder', label);
      ta.value = (Array.isArray(fl[k]) ? fl[k] : []).join('\n');
      lists[k] = ta;
      const lr = el('div'); lr.appendChild(el('span', 'ap-note', label)); lr.appendChild(ta);
      box.appendChild(lr);
    }
    box.appendChild(btn('Save filter', () => {
      const texts = {};
      for (const [k] of L.FILTER_LIST_KEYS) texts[k] = lists[k].value;
      save(L.scopeFilterPatch(texts));
    }));

    box.appendChild(el('div', 'ap-section-title', 'Settings'));
    // [patch path, label, current value]; ai.dailyCap (0-5000) replaces the legacy dailyCap field (same value, §3.2 alias).
    const nums = [
      [['oosDays'], 'Days down before a case opens', cfg.oosDays],
      [['maxCasesPerTick'], 'Cases per tick', cfg.maxCasesPerTick],
      [['ai', 'dailyCap'], 'AI calls per day (0–5000)', cfg.ai ? cfg.ai.dailyCap : cfg.dailyCap],
      [['queue', 'maxConcurrent'], 'Parallel investigations (1–4)', cfg.queue ? cfg.queue.maxConcurrent : null],
    ];
    const inputs = [];
    for (const [p, label, cur] of nums) {
      const r = el('div', 'ap-row');
      const i = el('input', 'ap-input'); i.type = 'number'; i.setAttribute('aria-label', label); i.value = cur == null ? '' : String(cur);
      inputs.push([p, i, cur]);
      r.appendChild(el('span', null, label)); r.appendChild(i);
      box.appendChild(r);
    }
    box.appendChild(btn('Save settings', () => {
      const patch = {};
      for (const [p, i, cur] of inputs) {
        const v = parseInt(i.value, 10);
        if (!Number.isFinite(v) || v === cur) continue;
        if (p.length === 1) patch[p[0]] = v;
        else patch[p[0]] = Object.assign(patch[p[0]] || {}, { [p[1]]: v });
      }
      if (Object.keys(patch).length) save(patch);
    }));
    box.appendChild(el('div', 'ap-note', L.reliabilityHint(s)));
  }

  // ── Diagnostics ─────────────────────────────────────────────────────────
  function renderDiag() {
    const box = part('diag');
    clear(box);
    const s = st.status;
    if (!s || s.ok === false) return;
    const w = s.worker;
    const lt = s.lastTick || null;
    const ai = s.ai || {};
    const res = s.resources || {};
    box.appendChild(kv([
      ['Worker', typeof w === 'string' ? w : (w ? String(w.state || '') + (w.breakerState ? ' / breaker ' + String(w.breakerState) : '') : '')],
      ['Supervisor', s.supervisorEnabled ? 'on' : 'off'],
      ['Last tick', lt ? L.formatTime(lt.at) + ' · ' + lt.ms + ' ms · cpu ' + lt.cpuMs + ' ms · ' + String(lt.outcome || '') : ''],
      ['AI today', ai.today == null ? '' : ai.today + ' / ' + ai.cap],
      ['AI latency p50 / p95', ai.p50 == null ? '' : ai.p50 + ' / ' + ai.p95 + ' ms'],
      ['Gateway p95', ai.gatewayP95 == null ? '' : ai.gatewayP95 + ' ms'],
      ['AI lanes', ai.lanes ? Object.keys(ai.lanes).map((k) => k + ' ' + ai.lanes[k]).join(', ') : ''],
      ['AI outcomes', ai.outcomes ? Object.keys(ai.outcomes).map((k) => k + ' ' + ai.outcomes[k]).join(', ') : ''],
      ['Isolated lane', ai.isolatedAvailable == null ? '' : (ai.isolatedAvailable ? 'available' : 'not available')],
      ['AI cost', String(ai.cost || 'not reported by AI lanes')],
      ['Memory', res.rssMb == null ? '' : 'RSS ' + res.rssMb + ' MB · heap ' + res.heapUsedMb + ' MB'],
      ['Event loop p99', res.eventLoopP99Ms == null ? '' : res.eventLoopP99Ms + ' ms'],
      ['Durable jobs', s.jobs ? String(s.jobs.mode || (s.jobs.effective ? 'on' : 'off')) : 'off'],
    ]));
    const src = s.sources || {};
    if (Object.keys(src).length) {
      const t = el('table', 'ap-table');
      const h = el('tr'); for (const x of ['Source (24 h)', 'Live calls', 'Errors', 'Not warm', 'Cache only']) h.appendChild(el('th', null, x)); t.appendChild(h);
      for (const k of Object.keys(src)) {
        const v = src[k] || {};
        const tr = el('tr');
        for (const x of [k, v.calls, v.errors, v.not_warm, v.cache_only]) tr.appendChild(el('td', null, x == null ? '0' : x));
        t.appendChild(tr);
      }
      box.appendChild(t);
    }
    const rb = L.runButtons(s);
    const hr = el('div', 'ap-row');
    hr.appendChild(btn('Run harness (24 runs)', async () => {
      const r = await call(api.harnessRun({ runs: 24 }));
      if (r.ok) { note('Harness finished: ' + (r.summary ? r.summary.runsDone : 0) + ' runs. Report: ' + String(r.reportPath || '')); refreshStatus(); refreshCases(); }
    }, rb.harnessDisabled, rb.harnessHint));
    if (rb.harnessHint) hr.appendChild(el('span', 'ap-note', rb.harnessHint));
    box.appendChild(hr);
  }

  // ── refresh / visibility ────────────────────────────────────────────────
  async function refreshStatus() {
    let r;
    try { r = await api.status(); } catch (_) { r = { ok: false, code: 'INTERNAL' }; }
    st.status = r || { ok: false, code: 'UNAVAILABLE' };
    // V2: coverage is read on every status poll (no ap_* SQL on the main side while Autopilot is off).
    let cv = null;
    if (st.status.ok !== false && st.status.enabled && typeof api.coverage === 'function') {
      try { cv = await api.coverage(); } catch (_) { cv = null; }
    }
    const hadPass = !!(st.coverage && st.coverage.pass);
    st.coverage = cv && cv.ok ? cv : null;
    renderBanners();
    renderHeader();
    renderKpis();
    renderTiles();
    renderCoverage();
    if (hadPass !== !!(st.coverage && st.coverage.pass)) renderFilters();   // dropdown values come from the pass
    renderControls();
    renderDiag();
    if (st.settings) renderSettings();
  }
  async function refresh() {
    await refreshStatus();
    await refreshBoard();
    await refreshCases();
    await refreshUnits();
    if (st.drawer && st.drawer.unitPanel) {
      const p = st.drawer.unitPanel;
      const u = (st.units.items || []).find((x) => String(x.unit_id || '') === p.unit);
      if (u) { st.drawer = { unitPanel: { unit: p.unit, followUps: u.followUps || [], followUpGate: u.followUpGate || null } }; renderDrawer(); }
    } else if (st.drawer) await openCase(st.drawer.caseId, st.drawer.eventsOffset || 0);
  }

  function show() {
    root.style.display = 'flex';
    if (st.visible) return;
    st.visible = true;
    renderFilters();
    renderUnitFilters();
    renderTabs();
    refresh();
    st.timer = setInterval(() => { if (st.visible) { refreshStatus(); refreshBoard(); } }, POLL_MS);
    try { st.unsub = api.onChanged(() => { if (st.visible) refresh(); }); } catch (_) { st.unsub = null; }
  }
  function hide() {
    root.style.display = 'none';
    if (!st.visible) return;
    st.visible = false;
    if (st.timer) clearInterval(st.timer);
    st.timer = null;
    if (typeof st.unsub === 'function') { try { st.unsub(); } catch (_) {} }
    st.unsub = null;
  }

  bus.on('ui:view-change', ({ to } = {}) => {
    if (to === 'autopilot') show();
    else if (to !== 'settings') hide();   // Settings is a drawer over the current view
  });

  buildShell();
  mount.appendChild(root);
  if (doc.head && !doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    doc.head.appendChild(style);
  }
  addTab({ key: 'autopilot', view: 'autopilot', label: 'Autopilot', icon: '🛰️' });
  renderBanners();
  renderHeader();
  renderKpis();
  renderTabs();
  renderLists();

  const handle = { root, show, hide, refresh, get visible() { return st.visible; } };
  _state = { handle };
  return handle;
}

/** _resetForTests() -- allow init() again in a fresh fake DOM. */
export function _resetForTests() { _state = null; }
