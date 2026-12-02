/**
 * unit-detail.js -- Unit detail panel / drawer
 *
 * Slides in from the right when a unit is selected (ui:unit-select).
 * Slides out on close or ui:unit-deselect.
 *
 * Shows: unit fields | relay WOs | Uptake insights | notes | quick actions
 *
 * S9: relay WO cards, Uptake insights, lifecycle change form,
 *     AI Suggest wired (spinner + copy), Create WR → aap.autofill
 */

import bus           from '../bus.js';
import state         from '../state.js';
import { notes, ai, aap, relay, vendor } from '../bridge.js';
import { open as openWRModal, readFileAsAttachment } from './wr-modal.js';
import { open as openVendorReview } from './vendor-review-modal.js';
import { open as openDealerWOModal } from './dealer-wo-modal.js';
import { open as openRcaModal } from './rca-modal.js';
import { aperiaTireSectionHtml, wireAperiaTires } from './aperia-tires.js';

// RCA button shows on COMPLETED Repair timeline cards completed within this window.
const RCA_WINDOW_MS = 9 * 24 * 60 * 60 * 1000;
// Set by ui:unit-select when the user came from an "RCA to do" link: the WO whose
// RCA form should open as soon as its button renders. Expires after 30s.
let _pendingRca = null;
import toast         from '../components/toast.js';
import { redactForSharing } from '../util/redact.js';
import { pmOverdueDays } from '../util/pm-overdue.js';
import modal         from '../components/modal.js';
import { wrCardActionRowHtml, headerLifecycleButtonHtml, wireRelayActions, decisivReplyButtonHtml } from './relay-actions.js';
import { dtnaPostButtonHtml } from './dtna-actions.js';
import { dtnaStageButtonHtml } from './dtna-stage-actions.js';
import { isSafeHistoryUrl, isAmazonHost as _isAmazonHost, isSafeIdLinkUrl, wireIdLinks, vendorWoOf } from './id-links.js';
import { renderFollowUpText, relayActionDraftUnit, sanitizeFollowUpItem, followUpComposerFacts, buildFollowUpSlotPrompt, parseFollowUpSlots } from './relay-actions.js';
import { GATE_SENTENCES } from './autopilot-logic.js';
import { openCommentModal } from './relay-actions.js';
import { causeBlockHtml, aiStatusTagHidden, eventItemHtml, eventListHtml, legacyItemsHtml, legacyGroupHtml, moreButtonHtml, correctionDraftText } from './repair-timeline-logic.js';
export { isSafeHistoryUrl, isSafeIdLinkUrl, wireIdLinks } from './id-links.js';

let _panel    = null;
let _unit     = null;
let _notesVal     = '';
let _allConvoMsgs = [];

const FIELDS = [
  ['Equipment ID',       'equipmentId'],
  ['Asset Type',         'assetType'],
  ['Lifecycle State',    'lifecycleState'],
  ['Lifecycle Reason',   'lifecycleReason'],
  ['Domicile',           'domicileSite'],
  ['Operator',           'operator'],
  ['Manufacturer',       'manufacturer'],
  ['Body Type',          'bodyType'],
  ['Engine Manufacturer','engineManufacturer'],
  ['Fuel Type',          'fuelType'],
  ['Due Date',           'dueDate'],
  ['Open Unplanned WRs', 'openUnplanned'],
  ['Open Planned WRs',   'openPlanned'],
  ['Last Geofence',      'geofence'],
  ['Lat/Long',           'latLong'],
];

function _esc(s) {
  return String(s || '').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// S9: risk badge
function _riskBadge(score) {
  const n = parseInt(score, 10);
  if (isNaN(n)) return '';
  const cls = n >= 70 ? 'risk-high' : n >= 40 ? 'risk-medium' : 'risk-low';
  return '<span class="badge badge--' + cls + '">' + n + '</span>';
}

// S9: render relay WO section into #dp-relay-wos
function _loadRelayWOs(unit) {
  const el = document.getElementById('dp-relay-wos');
  if (!el) return;
  el.innerHTML = '<p class="dp-empty">Loading work orders...</p>';

  relay.getUnitCache(unit.equipmentId).then((data) => {
    if (!el) return;
    const wos = (data && data.workOrders) ? data.workOrders : [];
    if (wos.length === 0) {
      el.innerHTML = '<p class="dp-empty">No open work orders in Relay.</p>';
      return;
    }
    el.innerHTML = wos.map((wo) => {
      const statusCls = (wo.status || '').toLowerCase().includes('open') ? 'wo-open' : 'wo-closed';
      const ageDays   = wo.createdAt
        ? Math.floor((Date.now() - new Date(wo.createdAt).getTime()) / 86400000)
        : null;
      return `
        <div class="dp-relay-card">
          <span class="dp-relay-card__vendor">${_esc(wo.vendor || '--')}</span>
          <span class="badge badge--${statusCls}">${_esc(wo.status || 'Open')}</span>
          <span class="dp-relay-card__desc">${_esc(wo.description || '')}</span>
          ${ageDays !== null ? '<span class="dp-relay-card__age">' + ageDays + 'd</span>' : ''}
        </div>
      `;
    }).join('');
  }).catch(() => {
    if (el) el.innerHTML = '<p class="dp-empty">Could not load work orders.</p>';
  });
}

// S9: render Uptake insights into #dp-insights-list + risk badge into #dp-risk-badge
function _renderInsights(unit) {
  const badgeEl = document.getElementById('dp-risk-badge');
  if (badgeEl && unit.riskScore) {
    badgeEl.innerHTML = _riskBadge(unit.riskScore);
  }

  const listEl = document.getElementById('dp-insights-list');
  if (!listEl) return;
  const insights = Array.isArray(unit.insights) ? unit.insights : [];
  if (insights.length === 0) {
    listEl.outerHTML = '<p id="dp-insights-list" class="dp-empty">No active Uptake insights.</p>';
    return;
  }
  listEl.innerHTML = insights.map((ins) =>
    '<li class="dp-insight"><span class="dp-insight__type">[' + _esc(ins.type || 'insight') + ']</span> ' +
    _esc(ins.summary || String(ins)) + '</li>'
  ).join('');
}

// S9: lifecycle change form wiring
function _wireLifecycleForm(unit) {
  const btn      = document.getElementById('dp-lc-open');
  const form     = document.getElementById('dp-lc-form');
  const cancelEl = document.getElementById('dp-lc-cancel');
  const confirmEl= document.getElementById('dp-lc-confirm');
  const actionsEl= document.getElementById('dp-quick-actions');
  if (!btn || !form || !cancelEl || !confirmEl || !actionsEl) return;

  const stateEl  = document.getElementById('dp-lc-state');
  const reasonEl = document.getElementById('dp-lc-reason');

  // Auto-populate the reason based on the chosen state. Active -> Healthy;
  // Unavailable -> Off-site Shop Repair (the common default). The operator can
  // still pick any reason from the dropdown.
  function _autoReason() {
    if (!stateEl || !reasonEl) return;
    const st = (stateEl.value || '').toLowerCase();
    const want = st === 'active' ? 'HEALTHY' : (st.includes('unavail') ? 'OFFSITE_SHOP_REPAIR' : reasonEl.value);
    if (want && [...reasonEl.options].some((o) => o.value === want)) reasonEl.value = want;
  }
  if (stateEl) stateEl.addEventListener('change', _autoReason);

  btn.addEventListener('click', () => {
    actionsEl.style.display = 'none';
    form.style.display = 'flex';
    // Prefill the state with the unit's CURRENT state, then auto-set its reason.
    if (stateEl) {
      const cur = (unit.lifecycleState || '').toLowerCase();
      stateEl.value = cur.includes('unavail') ? 'Unavailable' : (cur === 'ordered' ? 'Ordered' : 'Active');
    }
    _autoReason();
  });

  cancelEl.addEventListener('click', () => {
    form.style.display = 'none';
    actionsEl.style.display = 'flex';
  });

  confirmEl.addEventListener('click', async () => {
    if (!unit.assetUrl) {
      toast.show('warn', 'No AAP URL for this unit', 3000);
      return;
    }
    const lcState  = document.getElementById('dp-lc-state').value;
    const lcReason = (document.getElementById('dp-lc-reason').value || '').trim();
    confirmEl.disabled = true;
    confirmEl.textContent = 'Saving...';
    try {
      // BUG FIX (2026-07-16): setLifecycleState() (src/scrapers/setLifecycle.js)
      // NEVER rejects/throws, even when the real AAP automation fails -- it
      // always resolves, with { success: false, message: '...' } on failure
      // (e.g. "Could not find lifecycle edit button", "Modal did not open",
      // "Apply Change button is disabled"). The try/catch here only catches
      // actual thrown errors (IPC-level failures), so a false "Lifecycle
      // changed to X" success toast was showing UNCONDITIONALLY regardless
      // of whether the automation actually succeeded inside AAP. Now
      // explicitly checks result.success below before treating this as a
      // success.
      const lcResult = await aap.setLifecycle(unit.equipmentId, unit.assetUrl, lcState, lcReason);
      if (!lcResult || !lcResult.success) {
        toast.show('error', 'Lifecycle change failed: ' + ((lcResult && lcResult.message) || 'Unknown error — AAP automation did not confirm the change'));
        return;
      }
      toast.show('success', 'Lifecycle changed to ' + lcState);
      form.style.display = 'none';
      actionsEl.style.display = 'flex';
    } catch (e) {
      toast.show('error', 'Lifecycle change failed: ' + e.message);
    } finally {
      confirmEl.disabled = false;
      confirmEl.textContent = 'Confirm';
    }
  });
}

// S9: AI Suggest wiring (spinner + copy button)
function _wireAISuggest(unit) {
  const btn      = document.getElementById('dp-ai-suggest');
  const askInput = document.getElementById('dp-ai-ask');
  const askBtn   = document.getElementById('dp-ai-ask-btn');
  const resultEl = document.getElementById('dp-ai-result');
  if (!btn || !resultEl) return;

  async function _runSuggest(promptOverride) {
    resultEl.style.display = 'block';
    resultEl.innerHTML = '<span class="dp-ai-spinner">⏳ Asking Orcha...</span>';
    try {
      let result;
      if (promptOverride) {
        const fullPrompt = '[Unit: ' + unit.equipmentId + '] ' + promptOverride;
        result = await ai.ask(fullPrompt);
      } else {
        result = await ai.suggest(unit);
      }
      const text = (result && result.text) ? result.text : JSON.stringify(result, null, 2);
      resultEl.innerHTML =
        '<div class="dp-ai-text">' + _esc(text) + '</div>' +
        '<button id="dp-ai-copy" class="detail-panel__btn dp-ai-copy-btn">Copy</button>';
      document.getElementById('dp-ai-copy').addEventListener('click', () => {
        navigator.clipboard.writeText(text).catch(() => {});
        toast.show('info', 'Copied to clipboard', 2000);
      });
    } catch (e) {
      resultEl.innerHTML = '<span class="dp-ai-error">' + _esc(e.message) + '</span>';
    }
  }

  btn.addEventListener('click', () => _runSuggest(null));

  if (askBtn && askInput) {
    askBtn.addEventListener('click', () => {
      const q = askInput.value.trim();
      if (q) _runSuggest(q);
    });
    askInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); const q = askInput.value.trim(); if (q) _runSuggest(q); }
    });
  }
}

// ── Live lifecycle (read straight from AAP) ─────────────────────────────────
const _lcNorm = (s) => String(s || '').trim().toUpperCase().replace(/[\s/-]+/g, '_');
// Does the LIVE AAP lifecycle match what was requested? State must match; the
// reason must match too when one was requested.
export function lifecycleMatches(live, wantState, wantReason) {
  if (!live || !live.ok) return false;
  if (_lcNorm(live.state) !== _lcNorm(wantState)) return false;
  return !wantReason || _lcNorm(live.reason) === _lcNorm(wantReason);
}
export function liveLifecycleText(live) {
  if (!live || !live.ok) return '';
  const st = live.stateLabel || live.state || '?';
  const rs = live.reasonLabel || live.reason || '';
  return st + (rs ? ' · ' + rs : '');
}

// Fetch the live lifecycle and reflect it on the Lifecycle tile + form.
// Updates the in-memory unit so the rest of the panel matches AAP.
async function _refreshLiveLC(unit) {
  const sub = document.getElementById('dp-act-lc-sub');
  const line = document.getElementById('dp-lc-live');
  if (!unit || !unit.assetUrl) {
    if (line) line.textContent = 'Live AAP status unavailable (no asset link)';
    return null;
  }
  if (!(window.aap && typeof window.aap.getLifecycle === 'function')) {
    // App core hasn't been restarted since this feature was added.
    if (line) line.textContent = 'Live AAP check needs an app restart (Ctrl+R) — showing last sync';
    return null;
  }
  if (sub) sub.textContent = (unit.lifecycleState || '') + ' · checking AAP…';
  let live = null;
  try { live = await aap.getLifecycle(unit.equipmentId, unit.assetUrl); } catch (e) { live = { ok: false, error: e.message }; }
  if (live && live.ok) {
    const txt = liveLifecycleText(live);
    const appHad = (unit.lifecycleState || '') + (unit.lifecycleReason ? ' · ' + unit.lifecycleReason : '');
    if (sub) { sub.textContent = '● LIVE ' + (live.stateLabel || live.state); sub.title = 'AAP now: ' + txt + (appHad ? '\nApp had: ' + appHad : ''); }
    if (line) line.textContent = 'AAP live: ' + txt + ' (checked ' + new Date(live.at || Date.now()).toLocaleTimeString() + ')';
    unit.lifecycleState = live.stateLabel || live.state || unit.lifecycleState;
    unit.lifecycleReason = live.reasonLabel || live.reason || unit.lifecycleReason;
  } else {
    if (sub) { sub.textContent = (unit.lifecycleState || '') + ' (not live)'; sub.title = 'Live check failed: ' + ((live && live.error) || 'unknown'); }
    if (line) line.textContent = 'Live AAP check failed: ' + ((live && live.error) || 'unknown') + ' — showing last sync';
  }
  return live;
}

// ── Attach documents to an open WR ─────────────────────────────────────────
// The unit's OPEN work requests (primary + secondary cards). Completed /
// closed / cancelled ones are skipped — a just-closed WR can still be the
// primary card, and documents shouldn't land on it by accident.
const _UUID_IN = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i;
export function openWrChoices(unit) {
  const u = unit || {};
  const out = [];
  const seen = new Set();
  const add = (w, kind) => {
    if (!w) return;
    const m = String(w.workRequestId || w._serviceUUID || w.serviceUrl || '').match(_UUID_IN);
    if (!m || seen.has(m[0].toLowerCase())) return;
    const st = String(w.serviceState || '');
    if (w.completed || /complet|closed|cancel/i.test(st)) return;
    seen.add(m[0].toLowerCase());
    const desc = String(w.issueDetails || w.issueSummary || w.serviceCategory || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    out.push({ id: m[0], kind, label: m[0].slice(0, 8) + (st ? ' · ' + st : '') + (desc ? ' · ' + desc : '') });
  };
  add(u, 'primary');
  (Array.isArray(u._secondaryWRs) ? u._secondaryWRs : []).forEach((w) => add(w, 'secondary'));
  return out;
}

// ── History tab "📋 Open" helpers (pure) ────────────────────────────────────
// Attribute-safe escaper (esc() below does not escape quotes).
function escAttr(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// isSafeHistoryUrl / isSafeIdLinkUrl / wireIdLinks live in ./id-links.js (re-exported
// above) so relay-actions.js can use them without an import cycle.

// Renderer port of src/utils/salesforce-url.js buildSalesforceUrl (same JSON, btoa
// instead of Buffer). Only plain case numbers are accepted.
export function buildSalesforceCaseUrl(caseNo) {
  const c = String(caseNo == null ? '' : caseNo).trim();
  if (!/^[A-Za-z0-9-]{1,40}$/.test(c)) return '';
  const sfJson = JSON.stringify({
    componentDef: 'forceSearch:searchPageDesktop',
    attributes: {
      term: c,
      scopeMap: { type: 'TOP_RESULTS' },
      context: { FILTERS: {}, disableIntentQuery: false, disableSpellCorrection: false },
      groupId: 'DEFAULT'
    },
    state: {}
  });
  return 'https://amazonfreightpartner.lightning.force.com/one/one.app#' + btoa(sfJson);
}

const _ID_LINK_KEY = { 'WR ID': 'wr', 'AMZ ID': 'amz', 'SF Case': 'sf', 'Vendor WO': 'vendor-wo' };
const _firstSafe = (list) => list.find((u) => u && isSafeIdLinkUrl(u)) || '';

// URL for a WR field label on WO object `o` (unit or planned/secondary WR), or ''.
export function idLinkUrl(label, o) {
  const w = o || {};
  if (label === 'WR ID' || label === 'AMZ ID') {
    const uuid = String(w._serviceUUID || '');
    return _firstSafe([w.serviceUrl, w._relayUrl,
      /^[A-Za-z0-9-]+$/.test(uuid) ? 'https://aap-na.corp.amazon.com/v2/service/' + uuid : '']);
  }
  if (label === 'SF Case') {
    return _firstSafe([w.savedSalesforceCaseUrl, w.salesforceCaseUrl, buildSalesforceCaseUrl(w.salesforceCase || w.savedSalesforceCase)]);
  }
  if (label === 'Vendor WO') {
    // The unit's offsite link may belong to another WR (_offsiteWrId): link only when this WR owns it.
    if (w._offsiteWrId && w.workRequestId && String(w._offsiteWrId) !== String(w.workRequestId)) return '';
    return _firstSafe([w.offsiteShopEventUrl, w.savedOffsiteUrl, w.asistSrUrl]);
  }
  return '';
}

// One `.dp-wo-field` chip. Unlinked output is byte-identical to the old inline map;
// linked fields keep the same inner spans and carry the URL on the outer span.
export function woFieldHtml(f, o) {
  const inner = '<span class="dp-wo-field__k">' + esc(f[0]) + '</span><span class="dp-wo-field__v">' + esc(f[1]) + '</span>';
  const key = _ID_LINK_KEY[f[0]];
  // A Vendor WO tuple from vendorWoOf carries its own URL as f[2].
  const url = key === 'vendor-wo' && f.length > 2 ? (isSafeIdLinkUrl(f[2]) ? f[2] : '') : key ? idLinkUrl(f[0], o) : '';
  if (!url) return '<span class="dp-wo-field">' + inner + '</span>';
  return '<span class="dp-wo-field dp-wo-field--link" role="link" tabindex="0" data-id-link="' + escAttr(url) + '"'
    + ' data-id-link-field="' + key + '" title="Open in app window">' + inner + '</span>';
}

// Webview partition for the split view's right pane. Amazon pages need the
// default (Midway) session → ''. Same chain the split view always used.
export function splitPartitionFor(url) {
  const u = String(url || '');
  if (_isAmazonHost(u)) return '';
  if (u.indexOf('volvopg') > -1 || u.indexOf('asist.decisiv') > -1) return 'persist:vendor-volvo';
  if (u.indexOf('dtna') > -1 || u.indexOf('daimlertruck') > -1) return 'persist:vendor-dtna';
  if (u.indexOf('pssmfleet') > -1) return 'persist:vendor-paccar-pssmfleet';
  return 'persist:vendor-paccar';
}

// Which URLs a History WO's Open button puts in the split: Relay left; dealer
// portal right (stored dealer link → the unit's own offsite when this WO owns
// it), else the AAP offsite event, else nothing.
export function historyOpenUrls(entry, unit) {
  const e = entry || {};
  const refs = e.sourceRefs || {};
  const left = isSafeHistoryUrl(refs.relay) ? refs.relay : '';
  if (isSafeHistoryUrl(refs.dealer) && !_isAmazonHost(refs.dealer)) return { left, right: refs.dealer, rightKind: 'dealer' };
  const u = unit || null;
  const wo = String(e.workOrderId || '');
  if (u && wo) {
    const owns = u._offsiteWrId ? String(u._offsiteWrId) === wo : String(u.workRequestId || '') === wo;
    const url = owns ? (u.offsiteShopEventUrl || u.savedOffsiteUrl || u.asistSrUrl || '') : '';
    if (url && isSafeHistoryUrl(url) && !_isAmazonHost(url)) return { left, right: url, rightKind: 'dealer' };
  }
  if (isSafeHistoryUrl(refs.offsite)) return { left, right: refs.offsite, rightKind: 'offsite' };
  return { left, right: '', rightKind: 'none' };
}

// ── History tab repair-timeline card + per-WO AI 3C block (pure) ───────────
// Same m/d/yy format the Repair timeline has always used.
function _riFmtDate(ms) {
  if (!ms) return 'Unknown';
  try { var d = new Date(ms); return (d.getMonth()+1)+'/'+d.getDate()+'/'+String(d.getFullYear()).slice(2); }
  catch (_) { return 'Unknown'; }
}

var _3C_ROWS = [['complaint', 'Complaint'], ['cause', 'Cause'], ['correction', 'Correction']];

// Inner markup of one card's 3C slot. state: 'pending' | 'ready' | 'unavailable'.
export function render3cInner(threeC, state) {
  if (state === 'unavailable') return '<div class="dp-ri-3c dp-ri-3c--na">AI summary unavailable \u2014 use Refresh AI Analysis to retry</div>';
  if (state !== 'ready' || !threeC) return '<div class="dp-ri-3c dp-ri-3c--pending">AI 3C summary: summarizing\u2026</div>';
  var note = threeC.basis === 'aap+offsite' ? 'AI from AAP + dealer notes' : 'AI from AAP notes';
  var rows = _3C_ROWS.map(function(kv){
    var c = threeC[kv[0]] || {};
    var st = c.status || 'not_recorded';
    var text = st === 'not_recorded' ? 'Not recorded' : (c.text || 'Not recorded');
    var badge = (st === 'confirmed' || st === 'suspected')
      ? '<span class="dp-ri-3c-badge dp-ri-3c-badge--' + st + '">' + st + '</span>'
      : '';
    return '<div class="dp-ri-3c-row"><span class="dp-ri-3c-k">' + kv[1] + '</span>' +
      '<span class="dp-ri-3c-v' + (st === 'not_recorded' ? ' dp-ri-3c-v--none' : '') + '">' + esc(text) + '</span>' + badge + '</div>';
  }).join('');
  return '<div class="dp-ri-3c"><div class="dp-ri-3c-title">AI 3C summary <span class="dp-ri-sub-note">(' + note + ', verify before use)</span></div>' + rows + '</div>';
}

// One Repair timeline card. ctx = { buttonsHtml, woSummaries }. With
// woSummaries false this is the exact pre-3C markup.
export function historyTimelineCardHtml(e, ctx) {
  var c = ctx || {};
  var dur = e.durationHours != null ? (e.durationHours + 'h') : 'Unknown';
  var cost = e.estimateCost != null ? (' \u00b7 est $' + e.estimateCost) : '';
  var slot = c.woSummaries
    ? '<div class="dp-ri-3c-slot" data-wo3c="' + escAttr(e.workOrderId) + '">' + render3cInner(e.threeC, e.threeC ? 'ready' : 'pending') + '</div>'
    : '';
  return '<div class="dp-ri-tl">' +
    '<div class="dp-ri-tl-head"><span class="dp-ri-tl-date">' + esc(_riFmtDate(e.reportedAt)) + '</span>' +
      '<span class="dp-ri-tl-vend">' + esc(e.vendor || 'vendor n/a') + '</span>' +
      '<span class="dp-ri-tl-status dp-ri-status-' + esc(e.status||'') + '">' + esc(e.status||'') + '</span>' + (c.buttonsHtml || '') + '</div>' +
    '<div class="dp-ri-tl-body">' +
      '<span class="dp-ri-tl-cat">' + esc(e.category || '') + (e.component ? ' / ' + esc(e.component) : '') + '</span>' +
      (e.complaint ? '<div class="dp-ri-tl-complaint">' + esc(e.complaint) + '</div>' : '') +
      '<div class="dp-ri-tl-meta">' + esc(dur) + cost + (e.rootCause ? ' \u00b7 ' + esc(e.rootCause) : '') + '</div>' +
      slot +
    '</div>' +
  '</div>';
}

// Patch rendered 3C slots in place from a repair-history:wo-3c results map
// ({ [workOrderId]: { status, threeC? } }). Slots without a result are untouched.
export function apply3cResults(root, results) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  var res = results || {};
  Array.prototype.forEach.call(root.querySelectorAll('[data-wo3c]'), function(el){
    var r = res[el.dataset && el.dataset.wo3c];
    if (!r) return;
    if (r.threeC) el.innerHTML = render3cInner(r.threeC, 'ready');
    else if (r.status === 'timeout' || r.status === 'error') el.innerHTML = render3cInner(null, 'unavailable');
  });
}

function _attachSectionHtml(unit) {
  const choices = openWrChoices(unit);
  if (!choices.length) {
    return '<div class="dp-section-title" style="margin-top:10px">Attach to open WR</div>' +
      '<p class="dp-empty" id="dp-wra-none">No open work request on this unit.</p>';
  }
  return '<div class="dp-section-title" style="margin-top:10px">Attach to open WR</div>' +
    '<div class="dp-lc-form" id="dp-wra" style="display:flex;flex-direction:column;gap:6px">' +
      '<label class="settings-label">Work request' +
        '<select id="dp-wra-wr" class="detail-panel__select" aria-label="Work request to attach to">' +
          choices.map((c) => '<option value="' + esc(c.id) + '">' + esc(c.label) + '</option>').join('') +
        '</select></label>' +
      '<div id="dp-wra-drop" class="wr-dropzone" tabindex="0" role="button" aria-label="Add files: drop here or press Enter to browse">' +
        '<span>Drag files here, or <button id="dp-wra-browse" type="button" class="wr-dropzone__browse">browse…</button> (PNG, JPEG, PDF)</span>' +
        '<input id="dp-wra-input" type="file" multiple accept="image/*,.pdf" style="display:none" />' +
      '</div>' +
      '<div id="dp-wra-list" class="wr-attach-list" aria-live="polite"></div>' +
      '<div class="dp-lc-row"><button id="dp-wra-upload" class="detail-panel__btn" disabled>Upload</button>' +
        '<button id="dp-wra-clear" class="detail-panel__btn detail-panel__btn--secondary" disabled>Clear</button></div>' +
      '<div id="dp-wra-result" class="wr-screenshot-label" aria-live="polite"></div>' +
    '</div>';
}

function _wireAttachToWR(unit) {
  const drop = document.getElementById('dp-wra-drop');
  if (!drop) return;
  const input  = document.getElementById('dp-wra-input');
  const browse = document.getElementById('dp-wra-browse');
  const list   = document.getElementById('dp-wra-list');
  const upBtn  = document.getElementById('dp-wra-upload');
  const clrBtn = document.getElementById('dp-wra-clear');
  const sel    = document.getElementById('dp-wra-wr');
  const result = document.getElementById('dp-wra-result');
  let files = []; // [{ name, dataUrl }]

  const render = () => {
    list.innerHTML = files.map((f, i) =>
      '<div class="wr-attach-item"><span>' + esc(f.name) + '</span> ' +
      '<button type="button" class="wr-dropzone__browse" data-wra-rm="' + i + '" aria-label="Remove ' + esc(f.name) + '">✕</button></div>').join('');
    upBtn.disabled = !files.length;
    clrBtn.disabled = !files.length;
  };
  const addFiles = async (fileList) => {
    for (const file of Array.from(fileList || [])) {
      const att = await readFileAsAttachment(file);
      if (!att) { toast.show('warn', 'Could not read "' + file.name + '"', 3000); continue; }
      if (att.warn) { toast.show('warn', '"' + file.name + '" ' + att.warn, 5000); continue; }
      files.push({ name: att.name, dataUrl: att.dataUrl });
    }
    result.textContent = '';
    render();
  };

  browse.addEventListener('click', (e) => { e.stopPropagation(); input.click(); });
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('wr-dropzone--over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('wr-dropzone--over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('wr-dropzone--over'); addFiles(e.dataTransfer && e.dataTransfer.files); });
  list.addEventListener('click', (e) => {
    const b = e.target.closest('[data-wra-rm]');
    if (!b) return;
    files.splice(parseInt(b.getAttribute('data-wra-rm'), 10), 1);
    render();
  });
  clrBtn.addEventListener('click', () => { files = []; result.textContent = ''; render(); });

  upBtn.addEventListener('click', async () => {
    const wrId = sel.value;
    const label = (sel.options[sel.selectedIndex] || {}).text || wrId;
    if (!wrId || !files.length) return;
    if (!window.confirm('Upload ' + files.length + ' file' + (files.length > 1 ? 's' : '') + ' to WR ' + label + '?')) return;
    upBtn.disabled = true; clrBtn.disabled = true; upBtn.textContent = 'Uploading…';
    result.textContent = '';
    try {
      if (!(window.aap && typeof window.aap.attachToWR === 'function')) throw new Error('needs an app restart (Ctrl+R) first');
      const r = await aap.attachToWR(wrId, files);
      const res = (r && Array.isArray(r.results)) ? r.results : [];
      const okN = res.filter((x) => x && x.ok).length;
      if (r && r.ok) {
        result.textContent = '✓ ' + okN + ' file' + (okN > 1 ? 's' : '') + ' uploaded to WR ' + wrId.slice(0, 8);
        toast.show('success', okN + ' file' + (okN > 1 ? 's' : '') + ' attached to WR ' + wrId.slice(0, 8), 5000);
        files = [];
      } else if (r && r.partial) {
        const failed = res.filter((x) => !(x && x.ok)).map((x) => (x && x.name) || 'file');
        result.textContent = '⚠ ' + okN + '/' + res.length + ' uploaded. Failed: ' + failed.join(', ');
        toast.show('warn', 'Some files failed to upload', 5000);
        // keep only the failed ones so a retry doesn't re-upload the good ones
        const failedSet = new Set(failed);
        files = files.filter((f) => failedSet.has(f.name));
      } else {
        result.textContent = '✗ Upload failed: ' + ((r && r.error) || 'unknown');
        toast.show('error', 'Upload failed: ' + ((r && r.error) || 'unknown'), 6000);
      }
    } catch (e) {
      result.textContent = '✗ Upload failed: ' + e.message;
      toast.show('error', 'Upload failed: ' + e.message, 6000);
    } finally {
      upBtn.textContent = 'Upload';
      render();
    }
  });
}

// S11: Create WR -> openWRModal (full modal with vendor/urgency/areas/screenshot)
function _wireCreateWR(unit) {
  const btn = document.getElementById('dp-create-wr');
  if (!btn) return;
  btn.addEventListener('click', () => { openWRModal(unit); });
}


// S23-9: Dealer WO panel helpers ----------------------------------------

function _checkIcon(s) { return s === 'pass' ? '✓' : s === 'warn' ? '⚠' : '✗'; }
function _checkCls(s)  { return s === 'pass' ? 'pass' : s === 'warn' ? 'warn' : 'fail'; }

function _renderInvestigation(result) {
  const sec = document.getElementById('dp-vendor-section');
  if (!sec) return;
  const { eligible, vendor: v, warnings = [], blocking = [], checks = {}, existingWO } = result;

  const ORDER = ['unit_data','vendor','lifecycle','offsite_match','relay_wo','mileage'];
  const checkRows = ORDER.filter(id => checks[id]).map(id => {
    const c = checks[id];
    const cls = _checkCls(c.status);
    return '<div class="dp-vnd-check dp-vnd-check--' + cls + '">' +
      '<span class="dp-vnd-check__icon">' + _checkIcon(c.status) + '</span>' +
      '<span class="dp-vnd-check__name">' + _esc(c.name || id) + '</span>' +
      '<span class="dp-vnd-check__detail">' + _esc(c.detail || '') + '</span>' +
      '</div>';
  }).join('');

  const blockHtml = blocking.length
    ? '<div class="dp-vnd-blocking">' +
        blocking.map(b => '<div class="dp-vnd-blocking__row">✗ ' + _esc(b) + '</div>').join('') +
      '</div>'
    : '';

  const warnHtml = warnings.length
    ? '<div class="dp-vnd-warnings">' +
        warnings.map(w => '<div class="dp-vnd-warn-row">⚠ ' + _esc(w) + '</div>').join('') +
      '</div>'
    : '';

  const existHtml = existingWO
    ? '<div class="dp-vnd-existing">' +
        '<span class="dp-vnd-existing__label">Existing case:</span> ' +
        (existingWO.url
          ? '<a class="dp-vnd-link" href="' + _esc(existingWO.url) + '" target="_blank" rel="noreferrer">' +
              _esc(existingWO.title || existingWO.caseNumber || 'Open') + '</a>'
          : '<span>' + _esc(existingWO.title || existingWO.caseNumber || '') + '</span>') +
      '</div>'
    : '';

  const vendorLabel = v === 'paccar' ? 'PACCAR / Kenworth / Peterbilt'
                    : v === 'volvo'  ? 'Volvo / ASIST'
                    : (v || 'Unknown');

  const startHtml = eligible
    ? '<button id="dp-vnd-start" class="detail-panel__btn detail-panel__btn--vendor" data-vendor="' + _esc(v) + '">Start ' + _esc(vendorLabel) + ' Portal</button>'
    : '<div class="dp-vnd-blocked">Cannot start Dealer WO. Resolve errors above.</div>';
  sec.innerHTML =
    '<div class="dp-vnd-header">' +
      '<span class="dp-vnd-badge dp-vnd-badge--' + _esc(v || 'unknown') + '">' + _esc(vendorLabel) + '</span>' +
      '<span class="dp-vnd-status dp-vnd-status--' + (eligible ? 'eligible' : 'blocked') + '">' +
        (eligible ? 'Eligible' : 'Blocked') + '</span>' +
    '</div>' +
    '<div class="dp-vnd-checks">' + checkRows + '</div>' +
    blockHtml + warnHtml + existHtml +
    '<div id="dp-vnd-actions" class="dp-vnd-actions">' + startHtml + '</div>' +
    '<div id="dp-vnd-progress" class="dp-vnd-progress" style="display:none"></div>';

  if (eligible) {
    document.getElementById('dp-vnd-start')
      .addEventListener('click', () => _startVendorWF(result.unit || _unit, v));
  }
}

function _renderProgress(p) {
  const el = document.getElementById('dp-vnd-progress');
  if (!el) return;
  el.style.display = 'block';
  const stepCls = (p.step || '').includes('error')    ? 'dp-vnd-step--error'
                : (p.step || '').includes('complete')  ? 'dp-vnd-step--done'
                : 'dp-vnd-step--active';
  el.innerHTML += '<div class="dp-vnd-step ' + stepCls + '">' +
    '<span class="dp-vnd-step__ts">' + new Date(p.ts || Date.now()).toLocaleTimeString() + '</span>' +
    '<span class="dp-vnd-step__label">' + _esc(p.step || '') + '</span>' +
    (p.detail ? '<span class="dp-vnd-step__detail">' + _esc(p.detail) + '</span>' : '') +
    '</div>';
  el.scrollTop = el.scrollHeight;
}

async function _showApproveCancel(workflowId, reviewPayload) {
  const payload = reviewPayload || { workflowId, unit: _unit && (_unit.id || _unit.equipmentId) || '' };
  await openVendorReview(payload, {
    onApprove: () => {
      const actEl = document.getElementById('dp-vnd-actions');
      if (actEl) actEl.innerHTML = '<span class="dp-vnd-step dp-vnd-step--active">Submitting...</span>';
    },
    onCancel: () => {
      const sec = document.getElementById('dp-vendor-section');
      if (sec) sec.dataset.workflowId = '';
      const actEl = document.getElementById('dp-vnd-actions');
      if (actEl) {
        actEl.innerHTML = '<button id="dp-vnd-reinvest" class="detail-panel__btn detail-panel__btn--secondary">Re-check eligibility</button>';
        const ri = document.getElementById('dp-vnd-reinvest');
        if (ri) ri.addEventListener('click', () => _wireVendorPanel(_unit));
      }
    },
  });
}
// Detect which dealer portal (if any) a unit routes to, mirroring the backend
// detectVendorFromUnit (src/vendors/base/relay-step.js): kenworth/peterbilt/
// paccar/kwne -> 'paccar', volvo -> 'volvo', everything else -> null (no
// automated dealer WO — e.g. Freightliner/DAIMLER, International, Mack).
function _detectVendorKey(unit) {
  const hay = [unit && unit.manufacturer, unit && unit.make, unit && unit.vendor, unit && unit.model]
    .map(s => String(s || '').toLowerCase()).join(' ');
  if (/kenworth|peterbilt|paccar|kwne/.test(hay)) return 'paccar';
  if (/volvo/.test(hay)) return 'volvo';
  return null;
}

async function _startVendorWF(unit, vendorKey) {
  console.log('[unit-detail] _startVendorWF', { unit: unit && (unit.equipmentId || unit.id), vendorKey, hasModal: typeof openDealerWOModal });
  if (typeof openDealerWOModal !== 'function') {
    toast.show('error', 'Dealer WO modal unavailable (load error)');
    return;
  }
  // Open the Dealer WO review modal first so the user can confirm city/state,
  // dealer, name, phone, and issue before portal automation fires. The resolved
  // formData is passed into the workflow so the orchestrator fills the real
  // request-service form from it instead of guessing from unit fields alone.
  openDealerWOModal(unit, vendorKey, async (formData) => {
    // S28: Record correction if Orcha suggested a different vendor (closes the learning loop)
    try {
      const aiResult = await ai.suggestVendor(unit).catch(() => null);
      if (aiResult && aiResult.vendor && aiResult.vendor.toLowerCase() !== vendorKey.toLowerCase()) {
        ai.recordCorrection({
          unitId:         unit.equipmentId || unit.id || '',
          field:          'vendor',
          orchaSuggested: aiResult.vendor,
          userChose:      vendorKey,
          context: {
            domicile:  unit.domicileSite || '',
            vendor:    vendorKey,
            component: unit.savedPrimaryComponent || '',
            make:      unit.manufacturer || unit.make || '',
            issue:     unit.issueSummary || '',
          },
        }).catch(() => {});
      }
    } catch (_) {}

    const startBtn = document.getElementById('dp-vnd-start');
    if (startBtn) { startBtn.disabled = true; startBtn.textContent = 'Starting...'; }
    const progressEl = document.getElementById('dp-vnd-progress');
    if (progressEl) { progressEl.style.display = 'block'; progressEl.innerHTML = ''; }
    try {
      const fn = vendorKey === 'paccar' ? vendor.startPaccar : vendor.startVolvo;
      const { workflowId } = await fn(unit, formData);
      const sec = document.getElementById('dp-vendor-section');
      if (sec) sec.dataset.workflowId = workflowId;
      // S25-6-A: do NOT call _showApproveCancel here — modal opens via vendor:review-ready bus event.
      toast.show('info', 'Dealer WO workflow started \u2014 waiting for portal...', 3000);
    } catch (e) {
      toast.show('error', 'Failed to start workflow: ' + e.message);
      if (startBtn) { startBtn.disabled = false; startBtn.textContent = 'Retry'; }
    }
  });
}

async function _approveWF(workflowId) {
  const btn = document.getElementById('dp-vnd-approve');
  if (btn) { btn.disabled = true; btn.textContent = 'Submitting...'; }
  try {
    await vendor.approve(workflowId);
    toast.show('success', 'Dealer WO approved and submitted');
  } catch (e) {
    toast.show('error', 'Approve failed: ' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Approve & Submit'; }
  }
}

async function _cancelWF(workflowId) {
  const btn = document.getElementById('dp-vnd-cancel');
  if (btn) { btn.disabled = true; btn.textContent = 'Cancelling...'; }
  try {
    await vendor.cancel(workflowId);
    toast.show('info', 'Dealer WO workflow cancelled');
    const sec = document.getElementById('dp-vendor-section');
    if (sec) sec.dataset.workflowId = '';
    const actEl = document.getElementById('dp-vnd-actions');
    if (actEl) {
      actEl.innerHTML = '<button id="dp-vnd-reinvest" class="detail-panel__btn detail-panel__btn--secondary">Re-check eligibility</button>';
      const ri = document.getElementById('dp-vnd-reinvest');
      if (ri) ri.addEventListener('click', () => _wireVendorPanel(_unit));
    }
  } catch (e) {
    toast.show('error', 'Cancel failed: ' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Cancel'; }
  }
}

// S23-13: off-fns for vendor bus listeners
let _vendorUnsubs = [];
function _teardownVendorBus() {
  _vendorUnsubs.forEach((fn) => fn());
  _vendorUnsubs = [];
}

// Off-fn for the live-timeline notes:updated IPC listener (renderRepairPane).
// Kept so a re-render, unit switch or close removes the previous listener
// instead of adding one more per render.
let _notesUnsub = null;
function _teardownNotesSub() {
  if (typeof _notesUnsub === 'function') { try { _notesUnsub(); } catch (_) {} }
  _notesUnsub = null;
}

// ── Repair Timeline (structured events) — design §15.2-§15.6 ────────────────
// One state object per renderRepairPane call (_rtCur); an older render's state is marked dead so its
// late rtGet answers are dropped. Renderer payload cache: unitId -> { rev, payload }, max 20 entries,
// oldest evicted, so a re-render paints the last payload synchronously before the refetch.
const _RT_CACHE_MAX = 20;
const _RT_DOM_MAX = 200;
const _rtCache = new Map();
let _rtCur = null;
const _RT_EMPTY = '<div class="dp-empty-state dp-empty-state--tl"><span class="dp-empty-state__icon">\uD83E\uDDE0</span>No AI timeline yet \u2014 generates on next Orcha scan. Add a manual update below any time.</div>';

function _rtCachePut(id, payload) {
  _rtCache.delete(id);
  _rtCache.set(id, { rev: payload.rev, payload: payload });
  while (_rtCache.size > _RT_CACHE_MAX) _rtCache.delete(_rtCache.keys().next().value);
}
function _rtAvailable() { return !!(typeof window !== 'undefined' && window.fleet && typeof window.fleet.rtGet === 'function'); }
function _rtUnitDown(unit) { return /unavail/i.test(String((unit && unit.lifecycleState) || '')); }
function _rtNewState(unit) {
  if (_rtCur) { _rtCur.dead = true; if (_rtCur.timer) clearTimeout(_rtCur.timer); }
  var id = String((unit && unit.equipmentId) || '');
  var avail = _rtAvailable();
  var c = avail ? _rtCache.get(id) : null;
  var usable = !!(c && c.payload && c.payload.available && c.payload.episode);
  _rtCur = { unit: unit, unitId: id, mode: !avail ? 'legacy' : (usable ? 'structured' : 'pending'), payload: usable ? c.payload : null,
    rev: usable ? (c.payload.rev || 0) : -1, ids: [], events: new Map(), loaded: 0, total: 0,
    inflight: false, again: false, timer: null, lastTimeline: null, moreBusy: false, dead: false };
  _rtWireDraftCorrection();
  return _rtCur;
}
// Refs shown in an event's details (safe hosts only; repair-timeline-logic.js checks again).
function _rtRefs(unit) {
  var u = unit || {};
  var out = [];
  if (u.workRequestId) out.push({ label: 'WR ' + String(u.workRequestId).slice(0, 8), url: u.serviceUrl || '' });
  var off = u.savedOffsiteUrl || u.offsiteShopEventUrl || u.asistSrUrl || '';
  if (off) out.push({ label: (u.asistSource === 'dtna' ? 'DTNA case' : 'Decisiv case'), url: off });
  return out;
}
function _rtCount(n) {
  var countEl = document.querySelector('.dp-section-count');
  if (countEl) countEl.textContent = n + ' events';
}
function _rtOuter(el, html) { if (el) el.outerHTML = html; }
function _rtInsert(el, pos, html) { if (el) el.insertAdjacentHTML(pos, html); }
function _rtStructuredBodyHtml(st, p) {
  var evs = (Array.isArray(p.events) ? p.events : []).slice(0, _RT_DOM_MAX);
  var legacy = Array.isArray(p.legacyLines) ? p.legacyLines : [];
  st.ids = evs.map(function(e) { return e.id; });
  st.events = new Map(evs.map(function(e) { return [e.id, JSON.stringify(e)]; }));
  st.loaded = evs.length;
  st.total = Number.isFinite(p.total) ? p.total : evs.length;
  st.rev = p.rev || 0;
  st.payload = p;
  var count = st.total + legacy.length;
  return {
    html: (count ? '' : _RT_EMPTY) + '<div class="dp-rt-list">' + eventListHtml(evs, { refs: _rtRefs(st.unit) }) + '</div>' +
      moreButtonHtml(st.loaded, st.total, _RT_DOM_MAX) + legacyGroupHtml(legacy),
    count: count,
  };
}
function _rtLegacyBodyHtml(text) {
  var r = legacyItemsHtml(text);
  return { html: r.count ? r.html : _RT_EMPTY, count: r.count };
}
// Legacy mode live push: today's markup through the shared builder (redacted display, raw data-entry).
function _rtPaintLegacy(st, text) {
  var tlEl = document.querySelector('.dp-orcha-timeline');
  if (!tlEl) return;
  var r = legacyItemsHtml(text);
  tlEl.innerHTML = r.html;
  _rtCount(r.count);
}
function _rtToLegacy(st) {
  var prev = st.mode;
  st.mode = 'legacy';
  if (prev === 'structured' || st.lastTimeline != null) {
    _rtPaintLegacy(st, st.lastTimeline != null ? st.lastTimeline : (st.unit.repairTimeline || ''));
  }
  if (prev === 'structured') {
    _rtOuter(document.querySelector('.dp-wo-cause-block'), causeBlockHtml(st.unit, null));
    var aiTag = document.querySelector('.dp-wo-card .dp-ai-tag--status');
    if (aiTag) aiTag.hidden = false;
  }
}
function _rtSchedule(st) {
  if (st.dead) return;
  if (st.timer) clearTimeout(st.timer);
  st.timer = setTimeout(function() { st.timer = null; _rtFetch(st); }, 300);
}
// One in-flight rtGet per render; a push during the call queues exactly one more.
function _rtFetch(st) {
  if (st.dead) return;
  if (!_rtAvailable()) { _rtToLegacy(st); return; }
  if (st.inflight) { st.again = true; return; }
  st.inflight = true;
  var limit = Math.min(50, Math.max(5, st.loaded || 0));
  var p;
  try { p = Promise.resolve(window.fleet.rtGet(st.unitId, limit > 5 ? { limit: limit } : {})); } catch (e) { p = Promise.reject(e); }
  p.then(function(res) {
    if (st.dead) return;
    if (!res || res.ok === false || !res.available || !res.episode) {
      if (res && res.ok !== false) _rtCache.delete(st.unitId);
      _rtToLegacy(st);
      return;
    }
    _rtCachePut(st.unitId, res);
    _rtApply(st, res);
  }).catch(function() { if (!st.dead) _rtToLegacy(st); })
    .then(function() { st.inflight = false; if (st.again && !st.dead) { st.again = false; _rtFetch(st); } });
}
// Patch in place (design §15.3): same id order -> replace only the changed items (by data-ev);
// otherwise replace the list. The whole .dp-wo-cause-block and the count are replaced every time.
function _rtApply(st, p) {
  var tl = document.querySelector('.dp-orcha-timeline');
  if (!tl) return;
  _rtOuter(document.querySelector('.dp-wo-cause-block'), causeBlockHtml(st.unit, p));
  var aiTag = document.querySelector('.dp-wo-card .dp-ai-tag--status');
  if (aiTag) aiTag.hidden = aiStatusTagHidden(st.unit.savedRepairStatus, p);
  var list = tl.querySelector('.dp-rt-list');
  if (st.mode !== 'structured' || !list) {
    st.mode = 'structured';
    var body = _rtStructuredBodyHtml(st, p);
    tl.innerHTML = body.html;
    _rtCount(body.count);
    return;
  }
  var refs = _rtRefs(st.unit);
  var evs = (Array.isArray(p.events) ? p.events : []).slice(0, _RT_DOM_MAX);
  var newIds = evs.map(function(e) { return e.id; });
  var hadLocal = !!list.querySelector('[data-rt-local]');
  var sameOrder = !hadLocal && newIds.length <= st.ids.length && newIds.every(function(id, i) { return id === st.ids[i]; });
  if (sameOrder) {
    evs.forEach(function(e) {
      var js = JSON.stringify(e);
      if (st.events.get(e.id) === js) return;
      var el = list.querySelector('[data-ev="' + e.id + '"]');
      var wasOpen = !!(el && el.querySelector('.dp-rt-ev__more') && !el.querySelector('.dp-rt-ev__more').hidden);
      _rtOuter(el, eventItemHtml(e, { refs: refs }));
      if (wasOpen) {
        var nel = list.querySelector('[data-ev="' + e.id + '"]');
        var more = nel && nel.querySelector('.dp-rt-ev__more');
        if (more) more.hidden = false;
      }
      st.events.set(e.id, js);
    });
  } else {
    list.innerHTML = eventListHtml(evs, { refs: refs });
    st.ids = newIds;
    st.events = new Map(evs.map(function(e) { return [e.id, JSON.stringify(e)]; }));
    st.loaded = evs.length;
  }
  var legacy = Array.isArray(p.legacyLines) ? p.legacyLines : [];
  st.total = Number.isFinite(p.total) ? p.total : st.loaded;
  st.rev = p.rev || 0;
  st.payload = p;
  _rtOuter(tl.querySelector('.dp-rt-more'), moreButtonHtml(st.loaded, st.total, _RT_DOM_MAX));
  var lg = tl.querySelector('.dp-rt-legacy');
  _rtOuter(lg, legacyGroupHtml(legacy, { open: !!(lg && lg.hasAttribute('open')) }));
  if (st.total + legacy.length) { var es = tl.querySelector('.dp-empty-state--tl'); if (es) es.remove(); }
  _rtCount(st.total + legacy.length);
}
// Show more: 20 per click, never more than 200 events in the DOM (design §15.4).
function _rtShowMore(st, btn) {
  if (!btn || btn.disabled || btn.hasAttribute('data-rt-cap') || st.mode !== 'structured' || st.moreBusy || !_rtAvailable()) return;
  st.moreBusy = true;
  btn.disabled = true;
  var refs = _rtRefs(st.unit);
  Promise.resolve().then(function() { return window.fleet.rtGet(st.unitId, { offset: st.loaded, limit: 20 }); }).then(function(res) {
    if (st.dead) return;
    if (!res || res.ok === false || !Array.isArray(res.events)) throw new Error((res && (res.error || res.code)) || 'no data');
    var fresh = res.events.filter(function(e) { return !st.events.has(e.id); }).slice(0, Math.max(0, _RT_DOM_MAX - st.loaded));
    var list = document.querySelector('.dp-rt-list');
    if (list && fresh.length) _rtInsert(list, 'beforeend', eventListHtml(fresh, { refs: refs }));
    fresh.forEach(function(e) { st.ids.push(e.id); st.events.set(e.id, JSON.stringify(e)); });
    st.loaded += fresh.length;
    if (Number.isFinite(res.total)) st.total = res.total;
    if (!fresh.length) st.total = st.loaded;
  }).catch(function(err) {
    toast.show('warn', 'Could not load more: ' + ((err && err.message) || 'error'), 4000);
  }).then(function() {
    st.moreBusy = false;
    if (!st.dead) _rtOuter(document.querySelector('.dp-rt-more'), moreButtonHtml(st.loaded, st.total, _RT_DOM_MAX));
  });
}
function _rtToggleDetails(item, btn) {
  var more = item.querySelector('.dp-rt-ev__more');
  if (!more) return;
  more.hidden = !more.hidden;
  if (btn) btn.textContent = more.hidden ? 'details \u25be' : 'details \u25b4';
  if (!more.hidden && !more._idWired) {
    more._idWired = true;
    wireIdLinks(more, function(u, o) { return (window.aap && window.aap.openUrl) ? window.aap.openUrl(u, o) : undefined; });
  }
}
// "We owe: correct AAP status" -> Draft correction (D12): the existing Add Relay Comment modal,
// pre-filled, visibility Internal only. The user reviews and posts; nothing is staged or auto-posted.
function _rtWireDraftCorrection() {
  if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function' || document._rtDraftWired) return;
  document._rtDraftWired = true;
  document.addEventListener('click', function(e) {
    var b = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-rt-draft-correction]') : null;
    if (!b || !_rtCur) return;
    var u = _rtCur.unit || {};
    if (!u.workRequestId) { toast.show('warn', 'No Relay work request for this unit', 4000); return; }
    Promise.resolve(openCommentModal(u, u.workRequestId, { modal: modal, bridge: window.relayWrites, toast: toast,
      confirm: function(m) { return window.confirm(m); } }, { initialText: correctionDraftText(u) }))
      .then(function() { var sel = document.querySelector('#ra-cm-visibility'); if (sel) sel.value = 'internal'; })
      .catch(function(err) { toast.show('error', 'Could not open: ' + ((err && err.message) || 'unknown'), 4000); });
  });
}

// S24-2: complete banner -- caseUrl deep-link + SR copy
function _renderCompleteBanner(el, p) {
  const sr    = p.caseNumber || "";
  const url   = p.caseUrl   || "";
  const altId = p.altId     || "";
  let html = "<div class=\"dp-vnd-complete-banner\">";
  html += "<span class=\"dp-vnd-complete-icon\">✓</span>";
  html += "<div class=\"dp-vnd-complete-body\">";
  html += "<span class=\"dp-vnd-complete-label\">Dealer WO created</span>";
  if (sr) {
    html += "<span class=\"dp-vnd-complete-sr\">";
    html += "<span class=\"dp-vnd-complete-sr-num\">" + _esc(sr) + "</span>";
    html += "<button class=\"dp-vnd-copy-btn\" data-copy=\"" + _esc(sr) + "\" title=\"Copy SR\">⧉</button>";
    html += "</span>";
  }
  if (altId && altId !== sr) {
    html += "<span class=\"dp-vnd-complete-altid\">" + _esc(altId) + "<button class=\"dp-vnd-copy-btn\" data-copy=\"" + _esc(altId) + "\" title=\"Copy ID\">⧉</button></span>";
  }
  if (url) {
    html += "<a class=\"dp-vnd-complete-link\" data-ext-url=\"" + _esc(url) + "\" href=\"#\">Open in portal ↗</a>";
  }
  html += "</div></div>";
  el.innerHTML = html;
  el.querySelectorAll(".dp-vnd-copy-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      navigator.clipboard.writeText(btn.dataset.copy).catch(() => {});
      toast.show("info", "Copied", 1800);
    });
  });
  if (url) {
    const lnk = el.querySelector(".dp-vnd-complete-link");
    if (lnk) lnk.addEventListener("click", (e) => {
      e.preventDefault();
      window.files.openExternal(url).catch(() => {});
    });
  }
}

// S24-3: error banner + retry button
function _renderErrorBanner(el, p) {
  const msg = p.error || "Unknown error";
  let html = "<div class=\"dp-vnd-error-banner\">";
  html += "<span class=\"dp-vnd-error-icon\">✗</span>";
  html += "<div class=\"dp-vnd-error-body\">";
  html += "<span class=\"dp-vnd-error-label\">Workflow error</span>";
  html += "<span class=\"dp-vnd-error-msg\">" + _esc(msg) + "</span>";
  html += "<button id=\"dp-vnd-retry\" class=\"detail-panel__btn detail-panel__btn--secondary dp-vnd-retry-btn\">Retry</button>";
  html += "</div></div>";
  el.innerHTML = html;
  const btn = el.querySelector("#dp-vnd-retry");
  if (btn) btn.addEventListener("click", () => _wireVendorPanel(_unit));
}

// S24-5: workflow history strip
function _relTs(ts) {
  const d = Date.now() - ts;
  if (d < 60000)  return "just now";
  if (d < 3600000) return Math.floor(d/60000) + "m ago";
  if (d < 86400000) return Math.floor(d/3600000) + "h ago";
  return Math.floor(d/86400000) + "d ago";
}

function _renderHistoryStrip(unitId) {
  const el = document.getElementById("dp-vnd-history-strip");
  if (!el) return;
  const hist = (state.slice("vendor").history || {})[unitId] || [];
  if (!hist.length) { el.innerHTML = ""; return; }
  const chips = hist.map(function(h, i) {
    const ok  = h.outcome === "complete";
    const lbl = ok ? (h.caseNumber || "WO") : (h.error ? h.error.slice(0,32) : "error");
    const rel = _relTs(h.ts || 0);
    const vCls = h.vendor === "paccar" ? "dp-vnd-badge--paccar" : h.vendor === "volvo" ? "dp-vnd-badge--volvo" : "dp-vnd-badge--unknown";
    const oCls = ok ? "dp-vnd-hist-chip--ok" : "dp-vnd-hist-chip--err";
    return "<button class=\"dp-vnd-hist-chip " + oCls + " \" data-idx=\"" + i + "\"><span class=\"dp-vnd-hist-chip__icon\">" + (ok ? "✓" : "✗") + "</span><span class=\"dp-vnd-hist-chip__vendor dp-vnd-badge " + vCls + "\"></span><span class=\"dp-vnd-hist-chip__label\">" + _esc(lbl) + "</span><span class=\"dp-vnd-hist-chip__rel\">" + _esc(rel) + "</span></button>";
  });
  el.innerHTML = "<div class=\"dp-vnd-hist-label\">History</div>" + chips.join("");
  el.querySelectorAll(".dp-vnd-hist-chip").forEach(function(btn) {
    btn.addEventListener("click", function(e) {
      e.stopPropagation();
      const idx = parseInt(btn.dataset.idx, 10);
      const h   = hist[idx];
      if (!h) return;
      const prev = el.querySelector(".dp-vnd-hist-tooltip");
      if (prev) prev.remove();
      const tt = document.createElement("div");
      tt.className = "dp-vnd-hist-tooltip";
      const isOk = h.outcome === "complete";
      let ttHtml = "";
      if (isOk) {
        ttHtml += "<span class=\"dp-vnd-hist-tt__sr\">" + _esc(h.caseNumber || "—") + "</span>";
        if (h.caseUrl) {
          ttHtml += "<a class=\"dp-vnd-hist-tt__link\" data-url=\"" + _esc(h.caseUrl) + "\" href=\"#\">Open ↗</a>";
        }
        if (h.dealerName) ttHtml += "<span class=\"dp-vnd-hist-tt__dealer\">" + _esc(h.dealerName) + "</span>"; // S25-12
      } else {
        ttHtml += "<span class=\"dp-vnd-hist-tt__err\">" + _esc(h.error || "unknown") + "</span>";
      }
      tt.innerHTML = ttHtml;
      btn.appendChild(tt);
      if (h.caseUrl) {
        const lnk = tt.querySelector(".dp-vnd-hist-tt__link");
        if (lnk) lnk.addEventListener("click", function(ev) {
          ev.preventDefault();
          window.files.openExternal(h.caseUrl).catch(function(){});
        });
      }
      document.addEventListener("click", function _dismiss(ev) {
        if (!tt.contains(ev.target) && ev.target !== btn) {
          tt.remove(); document.removeEventListener("click", _dismiss);
        }
      }, true);
    });
  });
}

// S28: Orcha Vendor AI Suggestion — renders recommendation card above eligibility
function _renderVendorAISuggest(unit) {
  const el = document.getElementById('dp-vnd-ai-suggest');
  if (!el) return;
  el.innerHTML =
    '<div class="dp-vnd-ai-card">' +
      '<div class="dp-vnd-ai-card__header">' +
        '<span class="dp-vnd-ai-card__icon">\uD83E\uDD16</span>' +
        '<span class="dp-vnd-ai-card__title">Orcha Vendor Intelligence</span>' +
        '<button id="dp-vnd-ai-run" class="dp-vnd-ai-card__btn">Analyze</button>' +
      '</div>' +
      '<div id="dp-vnd-ai-body" class="dp-vnd-ai-card__body">' +
        '<span class="dp-vnd-ai-card__hint">Click Analyze for AI-powered vendor recommendation</span>' +
      '</div>' +
    '</div>';
  const runBtn = document.getElementById('dp-vnd-ai-run');
  if (runBtn) {
    runBtn.addEventListener('click', async () => {
      const body = document.getElementById('dp-vnd-ai-body');
      runBtn.disabled = true;
      runBtn.textContent = '\u2026';
      body.innerHTML = '<span class="dp-vnd-ai-card__loading">\u26A1 Orcha analyzing vendor options\u2026</span>';
      try {
        const result = await ai.suggestVendor(unit);
        const rec = result && (result.vendor || result.recommendation || result.text || '');
        const confidence = result && result.confidence ? result.confidence : null;
        const reasoning = result && (result.reason || result.reasoning || '');
        const alt = result && result.alternatives ? result.alternatives : [];

        let html = '';
        if (rec) {
          html += '<div class="dp-vnd-ai-rec">';
          html += '<span class="dp-vnd-ai-rec__label">Recommended:</span>';
          html += '<span class="dp-vnd-ai-rec__vendor">' + _esc(rec) + '</span>';
          if (confidence) html += '<span class="dp-vnd-ai-rec__conf">' + confidence + '% confidence</span>';
          html += '</div>';
        }
        if (reasoning) {
          html += '<div class="dp-vnd-ai-reasoning">' + _esc(reasoning) + '</div>';
        }
        if (alt.length) {
          html += '<div class="dp-vnd-ai-alts"><span class="dp-vnd-ai-alts__label">Alternatives:</span> ' +
            alt.map(a => '<span class="dp-vnd-ai-alt-pill">' + _esc(a) + '</span>').join(' ') + '</div>';
        }
        if (!html) html = '<span class="dp-vnd-ai-card__hint">No recommendation available for this unit.</span>';
        body.innerHTML = html;
      } catch (e) {
        body.innerHTML = '<span class="dp-vnd-ai-card__error">' + _esc(e.message || 'AI unavailable') + '</span>';
      } finally {
        runBtn.disabled = false;
        runBtn.textContent = 'Re-analyze';
      }
    });
  }
}

// Phase 8/3: Workflow Intelligence suggestion card -- mirrors
// _renderVendorAISuggest's card style above, but auto-checks (no manual
// "Analyze" click needed) since the underlying check is a local pattern
// lookup, not an AI/network call. Renders nothing if no confirmed pattern
// matches this unit's vendor/component/issue -- no clutter for the common
// case. "Run Workflow" is honestly labeled informational-only: Phase 4
// (actual execution via the orchestrator) does not exist yet, so this must
function _wireVendorPanel(unit) {
  const sec = document.getElementById('dp-vendor-section');
  if (!sec) return;
  _teardownVendorBus();
  _renderVendorAISuggest(unit);  // S28: show AI suggestion card
  sec.innerHTML = '<p class="dp-empty">Checking eligibility...</p>';
  vendor.investigate(unit).then((result) => {
    _renderInvestigation(result);
    _renderHistoryStrip(unit.equipmentId || unit.id);
    // S25-6-B: reconnect if a workflow is already running for this unit
    const _eqId = unit.equipmentId || unit.id || '';
    vendor.getStatus().then((statusResult) => {
      const active = (statusResult && statusResult.active) || [];
      const running = active.find((w) => w.unit === _eqId);
      if (running && sec && !sec.dataset.workflowId) {
        sec.dataset.workflowId = running.workflowId;
        const progressEl = document.getElementById('dp-vnd-progress');
        if (progressEl) { progressEl.style.display = 'block'; }
        _renderProgress({ vendor: running.vendor, step: running.step, ts: running.startedAt,
          detail: 'Workflow reconnected (step: ' + running.step + ')' });
      }
    }).catch(() => {});
    _vendorUnsubs.push(
      bus.on('vendor:progress', (p) => {
        if (!sec.dataset.workflowId || p.workflowId !== sec.dataset.workflowId) return;
        _renderProgress(p);
      }),
      bus.on('vendor:review-ready', async (p) => {
        if (!sec.dataset.workflowId || p.workflowId !== sec.dataset.workflowId) return;
        _renderProgress({ ...p, step: 'review-ready', detail: 'Portal ready. Review then approve.' });
        await _showApproveCancel(sec.dataset.workflowId, p);
      }),
      bus.on('vendor:complete', (p) => {
        if (!sec.dataset.workflowId || p.workflowId !== sec.dataset.workflowId) return;
        _renderProgress({ ...p, step: 'complete', detail: 'Case: ' + (p.caseNumber || '') });
        const actEl = document.getElementById('dp-vnd-actions');
        if (actEl) _renderCompleteBanner(actEl, p);
        _renderHistoryStrip(unit.equipmentId || unit.id);
        toast.show('success', 'Dealer WO submitted successfully');
        _teardownVendorBus();
      }),
      bus.on('vendor:error', (p) => {
        if (!sec.dataset.workflowId || p.workflowId !== sec.dataset.workflowId) return;
        _renderProgress({ ...p, step: 'error', detail: p.error || 'Unknown error' });
        const actEl = document.getElementById('dp-vnd-actions');
        toast.show('error', 'Dealer WO error: ' + (p.error || 'unknown'));
        if (actEl) _renderErrorBanner(actEl, p);
        _renderHistoryStrip(unit.equipmentId || unit.id);
        _teardownVendorBus();
      }),
    );
  }).catch((e) => {
    if (sec) sec.innerHTML = '<p class="dp-empty dp-empty--error">Investigation failed: ' + _esc(e.message) + '</p>';
  });
}


// S25-10: Volvo ASIST Offsite Event panel
function _renderAsistContent(unit) {
  const url   = unit.savedOffsiteUrl || unit.offsiteShopEventUrl || '';
  const label = unit.asistLabel || unit.savedOffsiteEvent || unit.offsiteShopEvent || '';
  const src   = unit.asistSource || '';
  const srUrl = unit.asistSrUrl  || '';
  const ts    = unit.asistScrapedAt || '';
  const srcBadge = src === 'estimate' ? 'Fleet Estimate' : src === 'case' ? 'ASIST Case' : src === 'service_request' ? 'Service Request' : '';
  if (!url && !label) return null;
  let html = '<div class="dp-asist-content">';
  if (srcBadge) html += '<span class="dp-asist-badge dp-asist-badge--' + _esc(src) + '">' + _esc(srcBadge) + '</span> ';
  if (url) {
    const aHref = url.replace(/[']/g, '');
    html += '<a class="dp-asist-url" href="'+ aHref +'" target="_blank" rel="noreferrer">'+_esc(label||url)+'</a>';
  } else if (label) {
    html += '<span class="dp-asist-label">'+_esc(label)+'</span>';
  }
  if (srUrl && srUrl !== url) {
    const srHref = srUrl.replace(/[']/g, '');
    html += ' <a class="dp-asist-sr-link" href="'+ srHref +'" target="_blank" rel="noreferrer">'+'(SR)'+'</a>';
  }
  if (ts) html += '<div class="dp-asist-ts">Last enriched: '+_esc(ts.slice(0,10))+'</div>';
  // Dealer comment thread scraped from the offsite estimate/SR page (asistNotes).
  // This is where vendor status updates that never reach the Relay thread live
  // (e.g. "part was damaged, waiting for a new one"). Show it raw so the latest
  // dealer word is visible without opening Split View.
  const notes = (unit.asistNotes || '').trim();
  if (notes) {
    html += '<details class="dp-asist-notes"><summary>📄 Dealer comments (offsite)</summary>'
      + '<pre class="dp-asist-notes__body">' + _esc(notes.slice(0, 6000)) + '</pre></details>';
  }
  html += '</div>';
  return html;
}

function _wireAsistPanel(unit) {
  const panel  = document.getElementById('dp-asist-panel');
  const actEl  = document.getElementById('dp-asist-actions');
  const secEl  = document.getElementById('dp-offsite-section');
  if (!panel) return;
  const html = _renderAsistContent(unit);
  if (!html) {
    const isVolvo = (unit.make || '').toLowerCase().includes('volvo');
    if (!isVolvo && secEl) secEl.style.display = 'none';
    return;
  }
  panel.innerHTML = html;
  if (actEl && unit.asistSrUrl) actEl.style.removeProperty('display');
  const refreshBtn = document.getElementById('dp-asist-refresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', async () => {
      refreshBtn.disabled = true; refreshBtn.textContent = 'Enriching...';
      try {
        const srUrl = unit.asistSrUrl || unit.offsiteShopEventUrl;
        if (srUrl) {
          const res = await window.vendor.enrichAsist(srUrl);
          if (res && res.ok) {
            unit.asistLabel = res.bestLabel; unit.asistSource = res.source;
            unit.asistSrUrl = res.srUrl; unit.asistScrapedAt = res.scrapedAt;
            unit.savedOffsiteUrl = res.bestUrl; unit.savedOffsiteEvent = res.bestLabel;
            _wireAsistPanel(unit);
          }
        }
      } catch(e) { /* non-fatal */ }
      refreshBtn.disabled = false; refreshBtn.textContent = 'Re-enrich';
    });
  }

  // S25-12: staleness guard -- auto-trigger re-enrich if > 24h old
  if (unit.asistSrUrl && unit.asistScrapedAt) {
    const _age = Date.now() - new Date(unit.asistScrapedAt).getTime();
    if (_age > 86400000) {
      setTimeout(() => {
        const _rb = document.getElementById('dp-asist-refresh');
        if (_rb && !_rb.disabled) _rb.click();
      }, 1500);
    }
  }
}

// S23-9: Dealer WO quick-action button -- scroll to vendor section
function _wireDealerWOBtn(unit) {
  const btn = document.getElementById('dp-dealer-wo');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const sec = document.getElementById('dp-vendor-section');
    if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

// ── NEW: Command Center render helpers ──────────────────────────────────────
// ── helpers ───────────────────────────────────────────────────────────────────
function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function riskColor(n){return n>=70?'red':n>=40?'org':'grn';}
function downDays(unit){const ts=unit.created;if(!ts)return null;const t=new Date(ts).getTime();if(isNaN(t))return null;return Math.floor((Date.now()-t)/86400000);}
function relTime(ts){if(!ts)return'';const d=Date.now()-new Date(ts).getTime();if(d<3600000)return Math.floor(d/60000)+'m ago';if(d<86400000)return Math.floor(d/3600000)+'h ago';return Math.floor(d/86400000)+'d ago';}
function fmtDate(ts){if(!ts)return'';try{var d=new Date(ts);if(isNaN(d.getTime()))return'';return d.toLocaleDateString('en-US',{month:'short',day:'numeric',year:'2-digit'});}catch(e){return'';}}
function parseConvo(raw){
  if(!raw||typeof raw!=='string')return[];
  // Filter to non-empty lines only
  var lines=raw.split('\n').map(function(l){return l.trim();}).filter(function(l){return l.length>0;});
  
  // Find where conversation section starts
  var convoStart=-1;
  for(var i=0;i<lines.length;i++){
    if(lines[i]==='Conversation'||lines[i]==='Comments can not be edited.'){convoStart=i;break;}
  }
  
  // Fallback: try MM/DD - text format (user-saved notes)
  if(convoStart===-1){
    var DATE_LINE=/^(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s*[-\u2013]\s*(.+)$/;
    return lines.reduce(function(acc,line){
      var m=line.match(DATE_LINE);
      if(m&&m[2]&&m[2].trim().length>3){
        var isVendor=/amerit|freightliner|volvo|peterbilt|kenworth|ta truck|ta |tct|dealer|shop|penske|ryder|daimler|paccar|asist|navistar|international/i.test(m[2]);
        acc.push({date:m[1],text:m[2].trim(),side:isVendor?'vendor':'carrier'});
      }
      return acc;
    },[]);
  }
  
  // Parse Relay Garage conversation format
  var TIMESTAMP=/^((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},?\s+\d{4})\s+\d{1,2}:\d{2}(?:AM|PM)/i;
  var JUNK=/^(Work Request|Internal Only|Shared with|Enter Comments|DO NOT enter|Add Comment|Share Comment|Recipient|Comments can not|Conversation|Add Comment To|Share Comment With)$/i;
  var MONTH_MAP={Jan:'01',Feb:'02',Mar:'03',Apr:'04',May:'05',Jun:'06',Jul:'07',Aug:'08',Sep:'09',Oct:'10',Nov:'11',Dec:'12'};
  
  var results=[];
  var i=convoStart+1;
  while(i<lines.length){
    var line=lines[i];
    // Skip junk lines
    if(JUNK.test(line)){i++;continue;}
    // Look for timestamp pattern
    var tsMatch=line.match(TIMESTAMP);
    if(tsMatch){
      var dateStr=tsMatch[1]; // "Jul 2, 2026"
      var parts=dateStr.replace(',','').split(/\s+/);
      var mm=MONTH_MAP[parts[0]]||'??';
      var dd=parts[1].length<2?'0'+parts[1]:parts[1];
      var shortDate=mm+'/'+dd;
      
      // Collect message lines until next timestamp or end
      var msgLines=[];
      i++;
      while(i<lines.length){
        var ml=lines[i];
        if(JUNK.test(ml)){i++;continue;}
        if(TIMESTAMP.test(ml))break;
        // If this line is short (username) and next non-junk is a timestamp, stop
        if(ml.length<25){
          var peek=i+1;
          while(peek<lines.length&&JUNK.test(lines[peek]))peek++;
          if(peek<lines.length&&TIMESTAMP.test(lines[peek]))break;
        }
        msgLines.push(ml);
        i++;
      }
      var text=(function(_raw){
        return _raw
          // Trailing form junk (everything after)
          .replace(/\s*Enter Comments\.?\s*DO NOT enter[\s\S]*/i,'')
          .replace(/\s*Share Comment With[\s\S]*/i,'')
          .replace(/\s*Add Comment[\s\S]*/i,'')
          // "Shared with ..." anywhere
          .replace(/\s*Shared with (?:Carrier and Vendor|Vendor and Carrier|Vendor|Carrier)\s*/gi,' ')
          // "Work Order #N" noise
          .replace(/\s*Work Order (?:#?\d+|#\w+)\s*/gi,' ')
          // Dollar amounts
          .replace(/\$[\d,]+\.\d{2}/g,'[est]')
          // Phone numbers
          .replace(/(?:\+1)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?:[,\d]*)?/g,'')
          .replace(/One-click Connect Number:\s*/gi,'')
          // GPS coordinates
          .replace(/\bpoc:\s*[\d.-]+,\s*[\d.-]+/gi,'')
          .replace(/\d{1,3}\.\d{4,},\s*-?\d{1,3}\.\d{4,}/g,'')
          // Personal names in common patterns
          .replace(/\bs\/w\s+\w+/gi,'s/w [contact]')
          .replace(/\bspoken with\s+\w+/gi,'spoken with [contact]')
          .replace(/:\s*\w+\(\w+\)\s/g,': [contact] ')
          // Street addresses
          .replace(/\d+\s+[\w\s]+(?:St|Ave|Blvd|Rd|Dr|Ln|Way|Ct|Pl|Pkwy|Hwy),?\s*[\w\s]+,\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?(?:,\s*United States)?/gi,'[address]')
          // AMZ internal IDs
          .replace(/amz-[a-z0-9]+/gi,'')
          // Dangling "and Vendor/Carrier"
          .replace(/\s+and (?:Vendor|Carrier)\b/gi,'')
          // RelayGarage trailing
          .replace(/\s*RelayG(?:arage)?\s*$/i,'')
          // Trailing artifacts: lone periods, dashes, colons
          .replace(/[\s.:-]+$/,'')
          // Collapse spaces
          .replace(/\s{2,}/g,' ')
          .trim();
      })(msgLines.join(' ').trim());
      if(text.length>8 && !/^https?:\/\//i.test(text) && !/^(w\/nra|w\/chassis|wPV|Yard Location Update|est$|Tire repairs|\[phone\]|\[address\]$|\.\s*$)/i.test(text)){
        var isVendor=/amerit|freightliner|volvo|peterbilt|kenworth|ta truck|ta |tct|dealer|shop|penske|ryder|daimler|paccar|asist|navistar|international|decisiv/i.test(text);
        results.push({date:shortDate,text:text,side:isVendor?'vendor':'carrier'});
      }
    } else {
      i++;
    }
  }
  return results;
}
function parseDuration(raw){if(!raw)return null;var m=String(raw).match(/(\d+(?:\.\d+)?)/);return m?parseFloat(m[1]):null;}
function workDurationBar(unit){
  var created=unit.created;
  if(!created)return'';
  var start=new Date(created).getTime();
  if(isNaN(start))return'';
  var now=Date.now();
  var daysElapsed=Math.floor((now-start)/86400000);
  var durDays=parseDuration(unit.workDuration);

  // No workDuration: show open-ended elapsed bar (created → today)
  if(!durDays){
    var openCls=daysElapsed>14?'overdue':daysElapsed>7?'warn':'ok';
    return '<div class="dp-etc-wrap">'+
      '<div class="dp-etc-title"><span>Work Duration</span><span class="dp-etc-remain">'+daysElapsed+'d elapsed (no ETC set)</span></div>'+
      '<div class="dp-etc-track">'+
        '<div class="dp-etc-fill dp-etc-fill--'+openCls+'" style="width:100%"></div>'+
        '<div class="dp-etc-marker" style="left:97%"></div>'+
      '</div>'+
      '<div class="dp-etc-labels">'+
        '<span>Started '+fmtDate(created)+'</span>'+
        '<span>Day '+daysElapsed+'</span>'+
        '<span>Today '+fmtDate(now)+'</span>'+
      '</div>'+
    '</div>';
  }

  // Has workDuration: show progress bar vs ETC
  var end=start+(durDays*86400000);
  var pct=Math.min(Math.round(((now-start)/(end-start))*100),100);
  var overdue=now>end;
  var daysRemain=overdue?0:Math.ceil((end-now)/86400000);
  var cls=overdue?'overdue':pct>75?'warn':'ok';
  var label=overdue?('<span style="color:var(--red);font-weight:600">\u26a0 Overdue by '+Math.ceil((now-end)/86400000)+'d</span>'):(daysRemain+'d left of '+durDays+'d');
  return '<div class="dp-etc-wrap">'+
    '<div class="dp-etc-title"><span>Work Duration</span><span class="dp-etc-remain">'+label+'</span></div>'+
    '<div class="dp-etc-track">'+
      '<div class="dp-etc-fill dp-etc-fill--'+cls+'" style="width:'+pct+'%"></div>'+
      '<div class="dp-etc-marker" style="left:'+Math.min(pct,97)+'%"></div>'+
    '</div>'+
    '<div class="dp-etc-labels">'+
      '<span>Started '+fmtDate(created)+'</span>'+
      '<span>Day '+daysElapsed+' / '+durDays+'</span>'+
      '<span>ETC '+fmtDate(end)+'</span>'+
    '</div>'+
  '</div>';
}

// Relay Garage deep-link for a single unit. Mirrors the AAP Garage dashboard URL
// the scraper uses (src/scrapers/relay.js AAP_GARAGE_BASE) but WITHOUT the heavy
// vendor/status filter params — those would hide the unit if its vendor isn't in
// the whitelist. Tab follows where the unit's open WR actually lives so the row
// is visible on arrival; defaults to Unplanned.
var _AAP_GARAGE_BASE = 'https://aap-na.corp.amazon.com/v2/page/817ca098-8441-4329-a71e-6768f9d7e6c5';
function _garageUrlForUnit(unit){
  var id = (unit && (unit.equipmentId || unit.id)) || '';
  if (!id) return '';
  // Planned-only unit (e.g. a PM with no unplanned WR) -> land on the Planned tab.
  var planned   = parseInt(unit.openPlanned, 10)   || 0;
  var unplanned = parseInt(unit.openUnplanned, 10) || 0;
  var tab = (planned > 0 && unplanned === 0) ? 'Planned' : 'Unplanned';
  return _AAP_GARAGE_BASE + '?tab=' + tab + '&ids=' + encodeURIComponent(id);
}

// ── header ────────────────────────────────────────────────────────────────────
// Exported for tests.
export function renderHeader(unit){
  var isUnavail=(unit.lifecycleState||'').toLowerCase().includes('unavail');
  var risk=parseInt(unit.riskScore,10)||0;
  var hdrCls=isUnavail?'unavailable':risk>=60?'risk':'active';
  var dd=downDays(unit);
  var timerCls=dd>14?'dp-vital--red':dd>7?'dp-vital--org':'dp-vital--grn';
  var aapUrl=esc(unit.assetUrl||'');
  var relayUrl=esc(unit.serviceUrl||unit.savedOffsiteUrl||'');
  // FIX: same stale-URL priority bug as the split-view resolver below --
  // asistSrUrl (original SR link) must not win over offsiteShopEventUrl
  // (enrichment's best-known link, upgraded to /fleet/estimates/ when found).
  var offsiteUrl=esc(unit.offsiteShopEventUrl||unit.savedOffsiteUrl||unit.asistSrUrl||'');

  // meta row: make/model/year · type · fuel · domicile · operator
  // _resolveAssetType: maps raw AAP assetType/bodyType to human-friendly label
  function _resolveAssetType(unit) {
    var at = (unit.assetType || '').trim().toLowerCase();
    var bt = (unit.bodyType  || '').trim().toLowerCase();
    if (at === 'tractor' || bt === 'tractor') {
      return bt.includes('sleeper') ? 'Sleeper' : 'Day Cab';
    }
    if (at === 'standard' || bt === 'standard') return 'Box Truck';
    return unit.assetType || unit.bodyType || '';
  }
  var make=[unit.manufacturer||unit.make,unit.model,unit.modelYear].filter(Boolean).join(' ');
  var metaParts=[make,_resolveAssetType(unit),unit.fuelType,unit.domicileSite||unit.domicile,unit.operator,unit.program].filter(Boolean).map(esc);
  var meta=metaParts.join(' \u00b7 ');

  var vitals=[
    dd!==null?'<span class="dp-vital '+timerCls+'"><span class="dp-vital__icon">\u23f1</span>'+dd+'d down</span>':'',
    risk?'<span class="dp-vital dp-vital--'+riskColor(risk)+'"><span class="dp-vital__icon">\u26a1</span>Risk '+risk+'</span>':'',
    unit.openUnplanned>0?'<span class="dp-vital dp-vital--org"><span class="dp-vital__icon">\u26a0</span>'+unit.openUnplanned+' WR</span>':'',
    unit.urgent==='Yes'||unit.urgent===true?'<span class="dp-vital dp-vital--red"><span class="dp-vital__icon">\ud83d\udd34</span>URGENT</span>':'',
    unit.vendor?'<span class="dp-vital dp-vital--acc"><span class="dp-vital__icon">\ud83c\udfe2</span>'+esc(unit.vendor)+'</span>':'',
    unit.workDuration?'<span class="dp-vital dp-vital--muted"><span class="dp-vital__icon">\u23f3</span>'+esc(unit.workDuration)+'</span>':'',
  ].filter(Boolean).join('');

  var launchers=[
    aapUrl?'<button class="dp-launcher" title="Open AAP" data-aap-url="'+aapUrl+'">\ud83d\udd17 AAP</button>':'',
    relayUrl?'<button class="dp-launcher" title="Open Relay WR" data-ext-url="'+relayUrl+'">\ud83d\udcc4 Relay</button>':'',
    offsiteUrl?'<button class="dp-launcher" title="Open Offsite Portal" data-ext-url="'+offsiteUrl+'">\ud83c\udfe6 Portal</button>':'',
    // Daily Notes launcher: opens Relay + Offsite together in ONE inline split
    // panel (single close button) via _openInlineSplit — no more two separate
    // windows to close individually.
    (relayUrl||offsiteUrl)?'<button id="dp-launch-daily" class="dp-launcher" title="Open Relay + Offsite side-by-side (Daily Notes)">\ud83d\udccb Daily</button>':'',
    // ⟳ Change Lifecycle icon (opens the gated lifecycle modal; wired by wireRelayActions).
    headerLifecycleButtonHtml(unit),
  ].filter(Boolean).join('');

  return '<div class="dp-header dp-header--'+hdrCls+'">'+
    '<div class="dp-header__scan"></div>'+
    '<div class="dp-header__top">'+
      '<span class="dp-header__id dp-header__id--link" title="Open '+esc(unit.equipmentId)+' in Relay Garage" '+
        'data-aap-url="'+esc(_garageUrlForUnit(unit))+'">'+esc(unit.equipmentId)+'</span>'+
      (unit.vin?'<span class="dp-header__vin">'+esc(unit.vin)+'</span>':'')+
      '<span class="dp-header__state-badge dp-header__state-badge--'+(isUnavail?'unavailable':'active')+'">'+esc(unit.lifecycleState||'Active')+'</span>'+
      '<div class="dp-header__launchers">'+launchers+'</div>'+
      '<button id="dp-close" class="dp-header__close">\u00d7</button>'+
    '</div>'+
    (meta?'<div class="dp-header__meta">'+meta+'</div>':'')+
    (unit.lifecycleReason?'<div class="dp-header__reason">\u2192 '+esc(unit.lifecycleReason)+'</div>':'')+
    '<div class="dp-header__vitals">'+vitals+'</div>'+
    _pmLocationRow(unit)+
  '</div>';
}

// PM due-date pills + current location, shown in the detail header. PM values
// come from unit.pmB/pmX/dot/quarterlyLift (API: asset.maintenanceScheduleStatuses;
// scrape: parsed dueDate). Shows ALL set PM types (not hidden at 60 days like the
// grid), color-coded overdue/soon/ok. Location from unit.geofence || domicileSite.
export function _pmLocationRow(unit){
  function pill(label,val,raw){
    if(!val||val==='--')return '';
    var cls='dp-pm-pill--ok';
    var v=String(val).toLowerCase();
    var text=String(val);
    // Overdue with a known day count (from the raw due field) -> "<N>d over",
    // matching the Fleet table pill.
    if(v==='overdue'){ cls='dp-pm-pill--overdue'; var n=pmOverdueDays(raw); if(n) text=n+'d over'; }
    else {
      // val is "Mon D" (no year) — assume the NEXT occurrence: if that month/day
      // already passed this year, it's next year. Avoids the grid's this-year
      // misparse that flagged future dates as overdue.
      var now=new Date(); now.setHours(0,0,0,0);
      var d=new Date(val+' '+now.getFullYear());
      if(!isNaN(d.getTime())){
        if(d< now) d=new Date(val+' '+(now.getFullYear()+1));
        var days=Math.round((d-now)/86400000);
        cls=days<=0?'dp-pm-pill--overdue':days<=30?'dp-pm-pill--soon':'dp-pm-pill--ok';
        if(days<0) text=(-days)+'d over';
        else if(days===0) text='due today';
      }
    }
    return '<span class="dp-pm-pill '+cls+'"><span class="dp-pm-pill__lbl">'+esc(label)+'</span>'+
           '<span class="dp-pm-pill__val">'+esc(text)+'</span></span>';
  }
  var pills=[pill('PM B',unit.pmB,unit.pmBDue),pill('PM X',unit.pmX,unit.pmXDue),pill('DOT',unit.dot,unit.dotDue),pill('Qtrly Lift',unit.quarterlyLift,unit.quarterlyLiftDue)].filter(Boolean).join('');
  var loc=unit.geofence||unit.domicileSite||unit.domicile||'';
  var locChip=loc?'<span class="dp-pm-loc"><span class="dp-pm-loc__icon">\ud83d\udccd</span>'+esc(loc)+'</span>':'';
  if(!pills&&!locChip)return '';
  return '<div class="dp-header__pmloc">'+locChip+(pills?'<span class="dp-pm-pills">'+pills+'</span>':'')+'</div>';
}

// ── tabs ──────────────────────────────────────────────────────────────────────
function renderTabs(unit){
  var woCount=(unit.openUnplanned||0)+(unit.openPlanned||0);
  var insCount=(unit.insightsList||[]).length;
  function badge(n,red){return n?'<span class="dp-tab__badge'+(red?' dp-tab__badge--red':'')+'">'+n+'</span>':'';}
  var tabs=[
    {id:'repair',label:'Repair',b:badge(woCount,true)},
    {id:'intel', label:'Intel', b:badge(insCount,false)},
    {id:'actions',label:'Actions',b:''},
    {id:'history',label:'History',b:''},
  ];
  var isUnavail=(unit.lifecycleState||'').toLowerCase().includes('unavail');
  var risk=parseInt(unit.riskScore,10)||0;
  var def=isUnavail||woCount>0?'repair':risk>=60?'intel':'repair';
  return '<div class="dp-tabs">'+tabs.map(function(t){return'<button class="dp-tab'+(t.id===def?' active':'')+'" data-tab="'+t.id+'">'+t.label+t.b+'</button>';}).join('')+'</div>';
}

// ── Split-view auto-draft helpers ──────────────────────────────────────────────
// Builds a draft comment for the Relay Garage comment box based on the unit's
// latest offsite update or escalation need. Returns null if nothing meaningful.
function _buildRelayDraft(unit) {
  if (!unit) return null;
  var tl = (unit.repairTimeline || '').trim();
  var lines = tl ? tl.split('\n').filter(Boolean) : [];
  var lastLine = lines.length ? lines[lines.length - 1] : '';

  // Calculate days since last timeline entry
  var daysSilent = 0;
  var dateMatch = lastLine.match(/^(\d{1,2})\/(\d{1,2})/);
  if (dateMatch) {
    var now = new Date();
    var entryDate = new Date(now.getFullYear(), parseInt(dateMatch[1],10) - 1, parseInt(dateMatch[2],10));
    if (entryDate > now) entryDate.setFullYear(now.getFullYear() - 1);
    daysSilent = Math.round((now - entryDate) / (24*60*60*1000));
  }

  var vendor = unit.vendor || 'vendor';
  var equipId = unit.equipmentId || '';

  // If 3+ days since last update — escalation draft
  if (daysSilent >= 3) {
    return 'Requesting repair status update on unit ' + equipId + '. No logged vendor activity in ' + daysSilent + ' days. Please provide current repair status, any parts pending, and estimated time to completion (ETC).';
  }

  // If there's a recent timeline entry with useful content — relay it
  var lastContent = lastLine.replace(/^\d{1,2}\/\d{1,2}\s*[-–]\s*/, '').trim();
  if (lastContent && lastContent.length > 10) {
    return 'Per latest update: ' + lastContent + ' — Tracking for next steps/ETC.';
  }

  return null;
}

// Builds a draft note for the offsite (Decisiv/ASIST) notes field.
// Requests status update / escalation from the dealer.
function _buildOffsiteDraft(unit) {
  if (!unit) return null;
  var tl = (unit.repairTimeline || '').trim();
  var lines = tl ? tl.split('\n').filter(Boolean) : [];
  var lastLine = lines.length ? lines[lines.length - 1] : '';

  var daysSilent = 0;
  var dateMatch = lastLine.match(/^(\d{1,2})\/(\d{1,2})/);
  if (dateMatch) {
    var now = new Date();
    var entryDate = new Date(now.getFullYear(), parseInt(dateMatch[1],10) - 1, parseInt(dateMatch[2],10));
    if (entryDate > now) entryDate.setFullYear(now.getFullYear() - 1);
    daysSilent = Math.round((now - entryDate) / (24*60*60*1000));
  }

  var equipId = unit.equipmentId || '';

  if (daysSilent >= 3) {
    return 'Requesting repair status update for unit ' + equipId + '. No activity logged in ' + daysSilent + ' days. Please provide: current repair status, parts status (if applicable), and estimated completion date. If repair is complete, please confirm so unit can be released back to service.';
  }

  // Default — general status request
  return 'Please provide a status update for unit ' + equipId + ': current repair progress, any parts pending, and estimated time to completion.';
}

// Autopilot Vendor follow-up for Split View (design §B16): the same templates and gates the
// Autopilot uses. Reads window.autopilot.status() on every call (one call per Split View open)
// and the unit's exact Autopilot units item. Returns the text to inject, or null to fall through
// to the existing drafts. Exported for tests.
export const SPLIT_RELAY_CURRENT_PREFIX = 'AUTOPILOT: RELAY ALREADY HAS THE LATEST OFF-SITE FACTS';
export const SPLIT_DEALER_QUESTION_TEXT = 'DEALER QUESTION PENDING - ANSWER IT YOURSELF (SEE JUST ME)';
export const SPLIT_DECISION_NEEDED_TEXT = 'DECISION NEEDED (INTERNAL) - NO DM SENT, SEE AUTOPILOT NEEDS YOU';
export async function splitFollowUpText(unit, side) {
  var ap = window.autopilot;
  if (!unit || !ap || typeof ap.status !== 'function' || typeof ap.units !== 'function') return null;
  var st = await ap.status();
  var fcfg = st && st.ok !== false && st.config && st.config.followUp;
  if (!fcfg || fcfg.enabled !== true || !unit.workRequestId) return null;
  var norm = function(s) { return String(s == null ? '' : s).trim().toUpperCase(); };
  var r = await ap.units({ q: unit.equipmentId, limit: 1 });
  var item = r && r.ok && Array.isArray(r.items) ? r.items[0] : null;
  if (!item || norm(item.unit_id) !== norm(unit.equipmentId)) return null;
  var fus = Array.isArray(item.followUps) ? item.followUps : [];
  var gate = item.followUpGate || null;
  var pending = function(a) { return fus.find(function(f) { return f && f.status === 'pending' && f.action === a; }) || null; };
  if (side === 'relay') {
    if (!window.relayWrites || typeof window.relayWrites.draftAction !== 'function') return null;
    var d = await window.relayWrites.draftAction({ kind: 'comment', template: 'offsite-update', workRequestId: unit.workRequestId,
      unit: relayActionDraftUnit(unit), userInputs: {} });
    var draft = d && d.ok ? String(d.draft || '').trim() : '';
    if (!draft) return null;
    if (!pending('offsiteUpdate') && gate && (gate.relayGate === 'RELAY_CURRENT' || gate.relayGate === 'NO_NEW_OFFSITE_FACTS')) {
      return SPLIT_RELAY_CURRENT_PREFIX + '\n' + draft;
    }
    return draft;
  }
  var ur = pending('updateRequest');
  if (ur) {
    var fu = sanitizeFollowUpItem(ur);
    if (!fu) return null;
    var facts = followUpComposerFacts(fu);
    var slots = null;
    if (window.ai && typeof window.ai.ask === 'function') {
      var timer = null;
      try {
        var to = new Promise(function(_, rej) { timer = setTimeout(function() { rej(new Error('split follow-up AI timeout')); }, 60000); });
        var res = await Promise.race([window.ai.ask(buildFollowUpSlotPrompt(fu, facts), { priority: 'high' }), to]);
        slots = parseFollowUpSlots(res, fu.asks.map(function(a) { return a.key; }), fu.template);
      } catch (_) { slots = null; } finally { if (timer) clearTimeout(timer); }
    }
    return renderFollowUpText(fu.template, facts, slots || {}, { refMode: 'dealer', asks: fu.asks, confirmAsks: fu.confirmAsks,
      repeat: fu.repeat, commitment: fu.commitment, escalate: fu.escalate }) || null;
  }
  if (pending('dealerQuestion')) return SPLIT_DEALER_QUESTION_TEXT;
  // A canonical-only decision has no dealer message behind it and is never DM'd.
  if (pending('decisionNeeded') || (gate && gate.gateDetail === 'decision_needed')) return SPLIT_DECISION_NEEDED_TEXT;
  if (gate && (gate.gate === 'WE_OWE_REPLY' || gate.gate === 'WE_OWE_DECISION')) return SPLIT_DEALER_QUESTION_TEXT;
  if (gate && gate.gate && GATE_SENTENCES[gate.gate]) {
    return 'AUTOPILOT: ' + GATE_SENTENCES[gate.gate].toUpperCase() + ' - NO DEALER REQUEST NEEDED NOW';
  }
  return null;
}

// AI-powered split-view draft injection. Generates a context-aware comment
// using the unit's timeline, vendor, issue, and days down. Injects into the
// webview textarea once the AI returns. Falls back to the basic template draft
// if the AI is unavailable or slow.
async function _injectAISplitDraft(webview, unit, side) {
  if (!unit || !webview) return;
  // Guard: webview must be attached to DOM and ready
  if (!webview.isConnected || !document.contains(webview)) return;
  var equipId = unit.equipmentId || '';
  var vendor = unit.vendor || 'unknown';
  var days = unit.workDuration || '?';
  var issue = unit.issueDetails || unit.issueSummary || '';
  var reason = unit.lifecycleReason || '';
  var tl = (unit.repairTimeline || '').split('\n').filter(Boolean).slice(-3).join(' | ') || 'none';

  // Inject basic fallback immediately so there's always something
  var fallback = side === 'relay' ? _buildRelayDraft(unit) : _buildOffsiteDraft(unit);
  var selector = side === 'relay'
    ? 'var ta=document.querySelector("textarea");if(!ta){var all=document.querySelectorAll("input[type=text],textarea");ta=all[all.length-1];}'
    : 'var ta=document.querySelector("textarea[name=user-reply]");if(!ta)ta=document.querySelector("textarea");';

  if (fallback) {
    if (!webview.isConnected) return;
    webview.executeJavaScript(
      'setTimeout(function(){' + selector +
      'if(ta){ta.focus();ta.value="";document.execCommand("insertText",false,' + JSON.stringify(fallback) + ');ta.style.background="#fffbe6";ta.blur();}' +
      '},1000)'
    ).catch(function(){});
  }

  // ── Live refresh gate (2026-10): the Split View button kicked a forced
  // per-unit Relay + Offsite re-scrape (+ canonical re-reason) and stashed the
  // promise on window.__splitRefresh. Await it (already time-capped by the
  // caller) so the reconcile draft below is built from FRESH data, not the last
  // full-sync snapshot. If it refreshed, note that so we can label the draft.
  var _refreshed = false;
  try {
    if (window.__splitRefresh) {
      var _rr = await window.__splitRefresh;
      if (_rr && _rr.ok) _refreshed = true;
    }
  } catch (_re) { /* refresh failed — proceed with whatever data we have */ }

  // ── Autopilot Vendor follow-up (§B16): same templates and gates as the Autopilot.
  // Any failure or no decision falls through to the drafts below (no regression).
  try {
    var _fuText = await splitFollowUpText(unit, side);
    if (_fuText && webview.isConnected) {
      webview.executeJavaScript(
        '(function(){' + selector +
        'if(ta){ta.focus();ta.value="";document.execCommand("insertText",false,' + JSON.stringify(_fuText) + ');ta.style.background="#e6f7ff";ta.blur();}' +
        '})()'
      ).catch(function(){});
      return;
    }
  } catch (_fe) { console.warn('[split-view] follow-up draft failed (' + side + '):', _fe && _fe.message); }

  // ── Reconcile-first (2026-10): if the Relay↔Offsite reconcile engine is
  // enabled, use its decision — the gap-fill (an Offsite update Relay is
  // missing) for the Relay pane, or the escalated vendor follow-up / dealer-ask
  // for the Offsite pane. This is the SAME reasoning that runs during sync, so
  // Split View auto-fills exactly what would be posted. If the engine is off,
  // low-confidence, or produces nothing, we fall through to the existing
  // simple draft below (no regression).
  try {
    if (window.relayReconcile && window.relayReconcile.draftForSplit) {
      var rec = await window.relayReconcile.draftForSplit(equipId, side);
      if (rec && rec.ok && rec.text && rec.text.length > 10 && webview.isConnected) {
        var _indLabel = _refreshed
          ? '\\ud83d\\udd04 Live-refreshed reconcile draft'
          : '\\u2705 Reconcile draft (Relay \\u2194 Offsite)';
        webview.executeJavaScript(
          '(function(){' + selector +
          'if(ta){ta.focus();ta.value="";document.execCommand("insertText",false,' + JSON.stringify(rec.text) + ');ta.style.background="#e6f7ff";ta.blur();' +
          'var ind=document.createElement("div");ind.id="ai-draft-indicator";ind.textContent="' + _indLabel + '";ind.style.cssText="font-size:11px;color:#3fb950;padding:4px 8px;margin-top:4px;";ta.parentElement.insertBefore(ind,ta.nextSibling);setTimeout(function(){if(ind)ind.remove();},4000);}' +
          '})()'
        ).catch(function(){});
        return; // reconcile draft used — skip the generic AI draft below
      }
    }
  } catch (e) { /* reconcile unavailable — fall through to the generic draft */ }

  // Show a small "AI drafting..." indicator near the textarea while waiting
  if (!webview.isConnected) return;
  webview.executeJavaScript(
    'setTimeout(function(){' + selector +
    'if(ta){var ind=document.createElement("div");ind.id="ai-draft-indicator";ind.textContent="🤖 AI drafting better comment...";ind.style.cssText="font-size:11px;color:#58a6ff;padding:4px 8px;margin-top:4px;";ta.parentElement.insertBefore(ind,ta.nextSibling);}' +
    '},1200)'
  ).catch(function(){});

  // Now ask AI for a better version (with 20s timeout — don't block if AI is busy)
  try {
    var prompt = 'You are a fleet coordinator writing a ' +
      (side === 'relay' ? 'Relay Garage comment' : 'vendor/dealer note') +
      ' for unit ' + equipId + '.\n\n' +
      'Unit: ' + equipId + ' | Vendor: ' + vendor + ' | Down: ' + days + ' | Reason: ' + reason + '\n' +
      'Issue: ' + issue + '\n' +
      'Recent timeline: ' + tl + '\n\n' +
      'STRICT RULES:\n' +
      '- ONLY reference vendors/names that appear in the data above. NEVER invent or guess vendor names.\n' +
      '- Tone: professional and firm but NOT aggressive or demanding. No "immediately", "respond today", "urgent action required".\n' +
      '- Write like a professional peer checking in — not a manager issuing demands.\n' +
      '- Keep it 1-2 sentences. Short and direct.\n' +
      '- Reference the ACTUAL current situation from the timeline.\n' +
      '- Do NOT assume lack of response if the last update was within 24 hours.\n\n' +
      (side === 'relay'
        ? 'Write a Relay Garage comment that checks on the current status. Examples of good tone:\n' +
          '- "Confirming unit cannot be diagnosed at this location — please advise on reassignment to [type]-capable vendor."\n' +
          '- "Parts confirmed on hand — requesting tech assignment and ETC for completion."\n' +
          '- "Checking in on repair progress. Please advise current status and ETC."\n' +
          '- "Estimate approved [date] — confirming parts have been ordered and ETA."'
        : 'Write a dealer/vendor note requesting a status update. Examples of good tone:\n' +
          '- "Checking in on repair progress for this unit. Please advise current status, any parts pending, and estimated completion."\n' +
          '- "Confirming parts received — please advise when tech can begin and estimated completion."\n' +
          '- "Following up on this case — please provide latest repair status and any outstanding items."') +
      '\n\nReturn ONLY the comment text — no JSON, no markdown, no quotes, no greeting/signature.';

    var _aiTimeout = new Promise(function(_, rej) { setTimeout(function() { rej(new Error('split-view AI timeout')); }, 60000); });
    var result = await Promise.race([window.ai.ask(prompt), _aiTimeout]);
    var text = (result && result.text) ? result.text.trim() : (typeof result === 'string' ? result.trim() : '');
    // Validate: must be plain text, not JSON, not empty
    if (text && text.length > 15 && !text.startsWith('{') && !text.startsWith('```')) {
      // Replace the fallback with the AI version (blue background to distinguish)
      if (!webview.isConnected) return;
      webview.executeJavaScript(
        '(function(){' + selector +
        'if(ta){ta.focus();ta.select();document.execCommand("insertText",false,' + JSON.stringify(text) + ');ta.style.background="#e6f7ff";ta.blur();}' +
        'var ind=document.getElementById("ai-draft-indicator");if(ind)ind.textContent="✅ AI draft ready";setTimeout(function(){if(ind)ind.remove();},3000);' +
        '})()'
      ).catch(function(){});
    } else {
      // AI returned but wasn't usable — remove indicator
      webview.executeJavaScript('(function(){var ind=document.getElementById("ai-draft-indicator");if(ind)ind.remove();})()').catch(function(){});
    }
  } catch (e) {
    // AI failed or timed out — remove indicator, fallback stays
    console.warn('[split-view] AI draft failed (' + side + '):', e.message);
    webview.executeJavaScript('(function(){var ind=document.getElementById("ai-draft-indicator");if(ind){ind.textContent="⚠️ AI unavailable — using template";setTimeout(function(){ind.remove();},3000);}})()').catch(function(){});
  }
}

// ── repair pane ───────────────────────────────────────────────────────────────
function _openInlineSplit(leftUrl, rightUrl, unitId, opts) {
  // opts.noDraft: open the panes WITHOUT pre-filling AI drafts (used by the
  // History tab work-order "Open" button — past WOs must never get today's
  // daily-note draft dropped into their comment boxes).
  var _splitOpts = opts || {};
  var existing = document.getElementById('dp-split-container');
  if (existing) existing.remove();
  if (!leftUrl && !rightUrl) return;

  // DTNA deep-link: a DTNA case URL opens on its default view, but the user
  // wants the COMMENTS tab. The suffix "?tabset-032e7=5194e" is a STABLE
  // (user-confirmed, always the same) Lightning tab-state that lands on
  // comments. Append it to DTNA case URLs (idempotent) so the offsite pane
  // opens straight on the comments the user actually needs.
  if (rightUrl && /dtna\.my\.site\.com\/Servicetracker\/s\/case\//i.test(rightUrl) && rightUrl.indexOf('tabset-032e7') === -1) {
    rightUrl = rightUrl + (rightUrl.indexOf('?') > -1 ? '&' : '?') + 'tabset-032e7=5194e';
  }

  var container = document.createElement('div');
  container.id = 'dp-split-container';
  container.className = 'dp-split-container';

  var html = '<div class="dp-split-header">' +
    '<span class="dp-split-title">' + esc(unitId) + ' \u2014 Live View</span>' +
    '<button class="dp-split-close" id="dp-split-close">\u2715 Close</button></div>';

  html += '<div class="dp-split-views">';
  if (leftUrl) {
    html += '<div class="dp-split-pane dp-split-pane--relay">' +
      '<div class="dp-split-pane-label">RELAY GARAGE</div>' +
      '<webview id="dp-wv-relay" src="' + leftUrl + '" class="dp-split-webview" allowpopups></webview></div>';
  }
  if (rightUrl) {
    // Vendor partition for the offsite URL; AAP offsite-event pages (History tab
    // WOs) are Amazon pages and use the default (Midway) session.
    var _part = splitPartitionFor(rightUrl);
    var _partAttr = _part ? ' partition="' + _part + '"' : '';

    html += '<div class="dp-split-pane dp-split-pane--offsite">' +
      '<div class="dp-split-pane-label">OFFSITE</div>' +
      '<webview id="dp-wv-offsite" src="' + rightUrl + '" class="dp-split-webview"' + _partAttr + ' allowpopups></webview></div>';
  }
  html += '</div>';

  container.innerHTML = html;
  document.getElementById('app').appendChild(container);
  document.getElementById('dp-split-close').addEventListener('click', function() { container.remove(); });

  // Proactive: if the offsite pane is DTNA, kick off a silent background warm
  // immediately (shared partition). Common case = it's already logged in by the
  // time the webview finishes loading, so no login page is ever shown. The
  // did-finish-load handler below is the fallback if it still lands on login.
  if (rightUrl && (rightUrl.indexOf('dtna') > -1 || rightUrl.indexOf('daimlertruck') > -1) && window.credentials && window.credentials.warmVendor) {
    // Pass the EXACT case URL so the hidden warm hits the same page that needs
    // auth (the Servicetracker root doesn't always trigger login).
    window.credentials.warmVendor('dtna', rightUrl).then(function(r) {
      console.log('[split-view] proactive DTNA warm:', r && r.loggedIn);
      var wv = document.getElementById('dp-wv-offsite');
      if (wv && r && r.loggedIn) { try { wv.reload(); } catch (_) {} }
    }).catch(function(){});
  }

  var relayWv = document.getElementById('dp-wv-relay');
  if (relayWv) {
    relayWv.addEventListener('dom-ready', function() {
      // Isolate the Relay conversation in the split-view webview so ONLY the
      // conversation shows (no top nav / title / breadcrumb / sidebar).
      //
      // KEY LESSON FROM THE ORIGINAL (git a247aa6): the original ALSO used
      // position:fixed + z-index, and the dropdown worked — because it pinned a
      // HIGHER ANCESTOR that CONTAINS the conversation, not the conversation
      // element itself. When a later rewrite pinned `.rg-full-height-sheet`
      // directly, the fixed context landed BETWEEN the dropdown trigger and
      // where its popover renders, which broke the "Share Comment With"
      // dropdown. So here we again pin the sheet's PARENT container full-screen
      // and let the sheet lay out normally inside it — dropdown context intact,
      // and the sheet fills the pinned container so it fills the view. We only
      // open comments first (the sheet doesn't exist until then) and target the
      // stable `.rg-full-height-sheet` to FIND the right container.
      relayWv.executeJavaScript(
        // EXACT ORIGINAL FIT LOGIC (git a247aa6) — the user confirmed the
        // original fit the window well. The ONLY thing that broke was FINDING
        // the container: the original located it from the <h1>Conversation</h1>
        // text, which the site changed. So we keep the original\'s container-pin
        // + body-sibling-hide VERBATIM, and just make container discovery
        // resilient: try the original h1 path first, then fall back to the
        // stable `.rg-full-height-sheet`\'s [aria-hidden] ancestor. No extra
        // flex/width manipulation — that is what made it stop fitting.
        '(function(){' +
        'if(window.__fleetConvFit)return;window.__fleetConvFit=true;' +
        // Click "Toggle Comments" first, exactly like the original.
        'setTimeout(function(){' +
          'var btns=document.querySelectorAll("button,a,[role=button]");' +
          'for(var i=0;i<btns.length;i++){if((btns[i].textContent||"").indexOf("Toggle Comments")>-1){btns[i].click();break;}}' +
          'function pin(){' +
            // ROOT-CAUSE FIX: find the conversation DIRECTLY by its stable
            // class. (The old findContainer did sheet.closest("[aria-hidden]"),
            // but the sheet ITSELF has aria-hidden="false" — so that returned
            // the sheet, then the width block searched INSIDE it, found nothing,
            // and silently skipped ALL width/hide work. That is why nothing
            // changed no matter what widths we set.)
            'var sheet=document.querySelector(".rg-full-height-sheet");' +
            'if(sheet){' +
              'function keep(kid){var rr=(kid.getAttribute&&kid.getAttribute("role")||"").toLowerCase();if(rr==="listbox"||rr==="menu"||rr==="dialog"||rr==="tooltip")return true;if(kid.getAttribute&&kid.getAttribute("aria-haspopup"))return true;if(kid.querySelector&&kid.querySelector("[role=listbox],[role=option]"))return true;return false;}' +
              // Pin the sheet\'s PARENT full-viewport (fills via inset:0) so the
              // dropdown\'s positioning context stays one level above the sheet.
              'var conv=sheet.parentElement||sheet;' +
              'conv.style.cssText="position:fixed;top:0;left:0;right:0;bottom:0;overflow-y:auto;overflow-x:hidden;background:#fff;z-index:99999";' +
              'try{' +
                'if(sheet){' +
                  'var node=sheet;' +
                  'while(node&&node!==document.body){' +
                    'var par=node.parentElement;if(!par)break;' +
                    // Hide this level\'s siblings (sidebar/nav/breadcrumb/equip).
                    'var kids=par.children;' +
                    'for(var k=0;k<kids.length;k++){var kid=kids[k];if(kid!==node&&!kid.contains(node)&&!keep(kid)){kid.style.setProperty("display","none","important");}}' +
                    // Grow the sheet\'s ancestor chain to full width (the sheet
                    // itself is a flex-shrink:0 482px item — override that).
                    'node.style.setProperty("flex","1 1 auto","important");' +
                    'node.style.setProperty("flex-grow","1","important");' +
                    'node.style.setProperty("flex-shrink","1","important");' +
                    'node.style.setProperty("flex-basis","auto","important");' +
                    'node.style.setProperty("width","auto","important");' +      // fluid: follow the container, not a fixed value
                    'node.style.setProperty("align-self","stretch","important");' + // stretch across the cross axis of the flex row
                    'node.style.setProperty("max-width","none","important");' +
                    'node.style.setProperty("min-width","0","important");' +
                    'node.style.setProperty("transition","none","important");' + // kill Relay\'s `transition:width 0.2s` so it can\'t animate back to 482
                    'node=par;' +
                  '}' +
                  // KEY (from DevTools): the hard width lock is NOT the sheet\'s
                  // direct child — it is a DEEPER wrapper, e.g. `.css-1f0gnkk`
                  // which has a literal `width:450px`. So walking one level in
                  // missed it. Instead, RECURSE through the sheet\'s descendants
                  // and neutralize any element that has an explicit fixed pixel
                  // width (a layout wrapper), making it fluid — but STOP
                  // descending into (and never touch) the combobox/listbox/menu
                  // so the "Share Comment With" dropdown is preserved.
                  'try{(function fluid(el,depth){' +
                    'if(!el||depth>6)return;' +
                    'var ch=el.children;' +
                    'for(var ci=0;ci<ch.length;ci++){' +
                      'var w=ch[ci];' +
                      'var rr2=(w.getAttribute&&w.getAttribute("role")||"").toLowerCase();' +
                      'if(rr2==="listbox"||rr2==="menu"||rr2==="combobox"||rr2==="option"||(w.getAttribute&&w.getAttribute("aria-haspopup"))){continue;}' + // skip dropdown, do not descend
                      'try{' +
                        'var cs=getComputedStyle(w);' +
                        // Only neutralize wrappers whose width is a fixed px and
                        // whose flex-direction is column (layout containers) OR
                        // that are clearly narrower than the sheet — leave text
                        // rows alone so we do not wreck line wrapping.
                        'if(/px$/.test(cs.width)){' +
                          'w.style.setProperty("width","auto","important");' +
                          'w.style.setProperty("max-width","none","important");' +
                          'w.style.setProperty("min-width","0","important");' +
                          'w.style.setProperty("align-self","stretch","important");' +
                          'w.style.setProperty("flex-grow","1","important");' +
                          'w.style.setProperty("flex-shrink","1","important");' +
                          'w.style.setProperty("flex-basis","auto","important");' +
                          'w.style.setProperty("transition","none","important");' +
                        '}' +
                      '}catch(e){}' +
                      'fluid(w,depth+1);' + // recurse into layout wrappers
                    '}' +
                  '})(sheet,0);}catch(e){}' +
                '}' +
              '}catch(e){}' +
              'return true;' +
            '}' +
            'return false;' +
          '}' +
          // The original ran pin() once after 2.5s. Retry a few times in case
          // the panel renders a bit later, but otherwise identical behavior.
          'var t=0;(function retry(){if(pin())return;if(++t<12)setTimeout(retry,500);})();' +
        '},1500);' +
        '})()'
      ).catch(function(e){ console.error('[split-view] isolate inject FAILED:', e && e.message); });

      // DROPDOWN INSPECTOR (read-only, temporary): install a MutationObserver
      // inside the webview that fires the instant the combobox\'s options
      // listbox is added to the DOM, and report EXACTLY what state it is in —
      // where it was inserted (portal to body? inside the sheet?), whether any
      // ancestor is display:none (our hide sweep), whether an overflow ancestor
      // clips it, its pointer-events, and what element sits at its center (an
      // overlay stealing the click). Everything is console.log\'d back to the
      // MAIN app console (which the user CAN see). Changes NOTHING about behavior.
      relayWv.executeJavaScript(
        '(function(){' +
        'if(window.__fleetPopoverProbe)return "already";window.__fleetPopoverProbe=true;' +
        'window.__fleetPopoverResult="(waiting - open the dropdown)";' +
        'function report(lb){' +
          'try{' +
            'var info={};' +
            'var cs=getComputedStyle(lb);info.disp=cs.display;info.vis=cs.visibility;info.pe=cs.pointerEvents;info.pos=cs.position;info.z=cs.zIndex;' +
            'var b=lb.getBoundingClientRect();info.rect=Math.round(b.left)+","+Math.round(b.top)+" "+Math.round(b.width)+"x"+Math.round(b.height);' +
            'var chain=[],n=lb,hiddenBy=null,clipBy=null;' +
            'while(n&&n!==document.body){var c2=getComputedStyle(n);var cls=((n.className&&n.className.baseVal!==undefined?n.className.baseVal:""+(n.className||""))||n.tagName).slice(0,18);chain.push(cls+"["+c2.display+"/"+c2.overflow.slice(0,7)+"]");if(c2.display==="none"&&!hiddenBy)hiddenBy=cls;if((c2.overflow==="hidden"||c2.overflow==="auto"||c2.overflow==="scroll")&&!clipBy)clipBy=cls;n=n.parentElement;}' +
            'info.parentIsBody=(lb.parentElement===document.body);' +
            'info.hiddenAncestor=hiddenBy;info.clipAncestor=clipBy;' +
            'info.chain=chain.join(" < ");' +
            'try{var el=document.elementFromPoint(Math.round(b.left+b.width/2),Math.round(b.top+Math.min(b.height/2,20)));info.atCenter=el?(((el.className&&el.className.baseVal!==undefined?el.className.baseVal:""+(el.className||""))||el.tagName).slice(0,20)):"null";info.atCenterIsInList=!!(el&&lb.contains(el));}catch(e){info.atCenter="err";}' +
            // Store the result on a global; the MAIN renderer polls this out
            // (webview console is NOT forwarded, but executeJavaScript reads work).
            'window.__fleetPopoverResult=JSON.stringify(info);' +
          '}catch(e){window.__fleetPopoverResult="ERR:"+(e&&e.message);}' +
        '}' +
        // FIX: when the options listbox appears, walk UP its ancestors and undo
        // any display:none / visibility:hidden that OUR isolation hide-sweep put
        // there. Root cause (confirmed by the probe): the popover renders inside
        // a container that our sweep had already set display:none (it had no
        // listbox child yet when we hid it, so keep() missed it), collapsing the
        // popover to 0x0. Un-hiding its ancestor chain restores it — surgical,
        // touches only the popover\'s own ancestors, nothing near the width code.
        'function unhide(lb){' +
          // The listbox is now positioned + sized correctly (probe confirmed
          // rect 440x80 on-screen), but it and an ancestor (css-1nuztn2) are
          // visibility:hidden, so it is invisible and clicks fall through it.
          // Since the listbox is PRESENT in the DOM, the dropdown IS open — so
          // forcing visibility:visible up its chain (and clearing our display:none)
          // reveals the options. We scope this to the listbox\'s own ancestors
          // only, and only while it exists, so nothing else is affected.
          'try{var n=lb;while(n&&n!==document.body){if(n.style){if(n.style.display==="none")n.style.setProperty("display","","");}var c3=getComputedStyle(n);if(c3.visibility==="hidden"){n.style.setProperty("visibility","visible","important");}n=n.parentElement;}}catch(e){}' +
          // Force the listbox + option rows visible.
          'try{lb.style.setProperty("visibility","visible","important");var opts=lb.querySelectorAll("[role=option]");for(var oi=0;oi<opts.length;oi++){opts[oi].style.setProperty("visibility","visible","important");}}catch(e){}' +
          // The probe shows the listbox is visible + correctly sized, but the
          // element at its center is css-1ffho3r (the conversation content) —
          // i.e. content is rendering ON TOP of the listbox (it is position:static
          // z:auto, so it stacks below in-flow content). Lift it above with a
          // stacking context so the options are actually visible + clickable.
          'try{lb.style.setProperty("position","relative","important");lb.style.setProperty("z-index","2147483647","important");lb.style.setProperty("background","#fff","important");}catch(e){}' +
          // Also lift its nearest positioned-able ancestor that carries the
          // popover, so the whole options panel floats above the content.
          'try{var pp=lb.parentElement;if(pp){pp.style.setProperty("position","relative","important");pp.style.setProperty("z-index","2147483647","important");}}catch(e){}' +
          'report(lb);' +
        '}' +
        'var obs=new MutationObserver(function(muts){' +
          'for(var i=0;i<muts.length;i++){var a=muts[i].addedNodes;for(var j=0;j<a.length;j++){var nd=a[j];if(nd.nodeType!==1)continue;' +
            'var lb=(nd.getAttribute&&nd.getAttribute("role")==="listbox")?nd:(nd.querySelector&&nd.querySelector("[role=listbox]"));' +
            'if(lb){(function(x){setTimeout(function(){unhide(x);},0);})(lb);return;}' +
          '}}' +
        '});' +
        'obs.observe(document.body,{childList:true,subtree:true});' +
        'return "armed";' +
        '})()'
      ).then(function(r){ console.log('[split-view] popover probe:', r); })
       .catch(function(e){ console.error('[split-view] popover probe inject failed:', e && e.message); });

      // Poll the probe result out of the webview into the MAIN renderer console
      // (which IS forwarded to window.log), every 2s for 60s. This is how we
      // read the webview state without needing to inspect the webview directly.
      (function(){
        var last = '';
        var pid = setInterval(function(){
          try {
            relayWv.executeJavaScript('window.__fleetPopoverResult||"(none)"').then(function(r){
              if (r && r !== last) { last = r; console.warn('[POPOVER RESULT] ' + r); }
            }).catch(function(){});
          } catch (e) {}
        }, 2000);
        setTimeout(function(){ clearInterval(pid); }, 60000);
      })();

      // Pre-fill Relay comment box with AI-generated draft
      var _u = _splitOpts.noDraft ? null : window.__splitUnit;
      if (_u) {
        setTimeout(function() {
          _injectAISplitDraft(relayWv, _u, 'relay');
        }, 5000);
      }
    });
  }

  var offsiteWv = document.getElementById('dp-wv-offsite');
  if (offsiteWv) {
    // Which vendor is this offsite pane? (for silent background login)
    var _offsiteVendor = '';
    if (rightUrl.indexOf('dtna') > -1 || rightUrl.indexOf('daimlertruck') > -1) _offsiteVendor = 'dtna';

    var _warming = false;
    var _warmAttempts = 0;
    var _maxWarmAttempts = 3; // bounded auto-retry so "takes a couple opens" is automatic
    // Detect a login page INSIDE the webview and, if found, silently warm the
    // vendor session in the background (shared partition) then reload the
    // webview so it comes back logged in — no window swap, no manual sign-in.
    // DTNA is TWO-STEP: step 1 shows ONLY a User ID field (no password yet), so
    // detect a login by password OR a user-id field + a Continue/Login button
    // (the old 'password AND user' check missed DTNA step 1 entirely — the
    // reason "already logged out, it does nothing"). We auto-retry up to 3x: on
    // reload this handler fires again; if it STILL shows login we warm again,
    // so the user doesn't have to manually re-open a couple times.
    function _checkOffsiteLoginAndWarm() {
      if (_warming || !_offsiteVendor || _warmAttempts >= _maxWarmAttempts) return;
      offsiteWv.executeJavaScript(
        '(function(){' +
        'var pw=document.querySelectorAll("input[type=password]").length;' +
        'var uid=document.querySelectorAll("input[placeholder*=\\"User\\" i],input[placeholder*=\\"Email\\" i],input[type=email],#signInName").length;' +
        'var bt=(document.body&&document.body.innerText||"").toLowerCase();' +
        'var ciam=bt.indexOf("dtna ciam")!==-1||bt.indexOf("enter your email or user id")!==-1||bt.indexOf("enter your password")!==-1;' +
        'return (pw>0||uid>0||ciam)?"login":"ok";' +
        '})()'
      ).then(function(result) {
        if (result !== 'login' || _warming || _warmAttempts >= _maxWarmAttempts) return;
        _warming = true;
        _warmAttempts++;
        console.log('[split-view] offsite login detected (' + _offsiteVendor + ') — warming (attempt ' + _warmAttempts + '/' + _maxWarmAttempts + ')');
        var warmUrl = rightUrl;
        try { warmUrl = offsiteWv.getURL() || rightUrl; } catch (_) {}
        var warm = (window.credentials && window.credentials.warmVendor)
          ? window.credentials.warmVendor(_offsiteVendor, warmUrl)
          : Promise.resolve({ ok: false });
        warm.then(function(r) {
          console.log('[split-view] warm result:', r && r.loggedIn);
          // Reload the webview — shared partition means it now has the session.
          try { offsiteWv.reload(); } catch (_) {}
          setTimeout(function() { _warming = false; }, 4000);
        }).catch(function(e) {
          console.warn('[split-view] warm failed:', e && e.message);
          _warming = false;
        });
      }).catch(function(){});
    }
    offsiteWv.addEventListener('did-finish-load', _checkOffsiteLoginAndWarm);
    offsiteWv.addEventListener('did-stop-loading', _checkOffsiteLoginAndWarm);

    offsiteWv.addEventListener('dom-ready', function() {
      offsiteWv.executeJavaScript('function waitForNotes(){var nb=document.querySelector("[data-testid=note-body]");var ta=document.querySelector("textarea[name=user-reply]");if(!nb){setTimeout(waitForNotes,1000);return;}var el=nb;while(el.parentElement&&el.parentElement!==document.body){el=el.parentElement;if(el.querySelector("[data-testid=note-body]")&&el.querySelector("textarea[name=user-reply]"))break;}el.style.cssText="position:fixed;top:0;left:0;right:0;bottom:0;overflow-y:auto;background:#fff;z-index:99999;padding:0";var sib=el.parentElement?el.parentElement.children:[];for(var i=0;i<sib.length;i++){if(sib[i]!==el)sib[i].style.display="none";}} setTimeout(waitForNotes,2000)').catch(function(){});

      // Pre-fill offsite notes textarea with AI-generated escalation/update
      var _u2 = _splitOpts.noDraft ? null : window.__splitUnit;
      if (_u2) {
        setTimeout(function() {
          _injectAISplitDraft(offsiteWv, _u2, 'offsite');
        }, 5000);
      }
    });
  }
}


function _parseComments(text) {
  if (!text) return [];
  var lines = text.split('\n');
  var comments = [];

  // Find "Enter Comments" marker at the end — comments are before it
  var endMarker = -1;
  for (var i = lines.length - 1; i >= 0; i--) {
    if (lines[i].indexOf('Enter Comments') > -1 || lines[i].indexOf('Add Comment') > -1) {
      endMarker = i;
      break;
    }
  }
  if (endMarker === -1) endMarker = lines.length;

  // Pattern: user, blank, date, blank, text, blank, "Work Request"/"Service Event", blank, "Internal Only"/"Vendor"
  // Scan for date pattern to identify comment blocks
  var dateRx = /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)s+d+,s+d{4}s+d+:d+[AP]M/;
  
  var i = 0;
  while (i < endMarker) {
    var line = (lines[i] || '').trim();
    // Skip empty lines
    if (!line) { i++; continue; }

    // Check if next non-empty line is a date
    var nextNonEmpty = '';
    var nextIdx = i + 1;
    while (nextIdx < endMarker && !(lines[nextIdx] || '').trim()) nextIdx++;
    nextNonEmpty = (lines[nextIdx] || '').trim();

    if (dateRx.test(nextNonEmpty) && line.length < 30 && /^[a-z]/i.test(line)) {
      // This is a username
      var user = line;
      var date = nextNonEmpty.replace(/\s*\(.*?\)\s*$/, ''); // strip "(X days ago)"

      // Skip past date to find message text
      var j = nextIdx + 1;
      while (j < endMarker && !(lines[j] || '').trim()) j++;
      var msgText = (lines[j] || '').trim();

      // Skip to find share type (Internal Only / Vendor)
      var share = 'Internal Only';
      var k = j + 1;
      while (k < endMarker && k < j + 6) {
        var sl = (lines[k] || '').trim();
        if (sl === 'Internal Only' || sl === 'Vendor') { share = sl; break; }
        k++;
      }

      if (msgText && msgText !== 'Work Request' && msgText !== 'Service Event' && msgText !== 'Internal Only') {
        comments.push({ user: user, date: date, text: msgText, share: share });
      }
      i = k + 1;
    } else {
      i++;
    }
  }
  return comments;
}

function _linkify(text) {
  return text.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" style="color:#58a6ff">$1</a>');
}


function _parseRelayConvo(raw) {
  if (!raw) return [];
  var msgs = [];
  // Comments are at the end, after "Toggle Comments" or near username patterns
  // Pattern: username\ndate\ntext\nWork Request|Service Event
  var lines = raw.split('\n');
  var i = 0;
  // Find start of comments section
  var commentStart = -1;
  for (i = 0; i < lines.length; i++) {
    if (lines[i].match(/^\w+$/)) {
      // Potential username - check if next line is a date
      var nextLine = lines[i + 1] || '';
      if (nextLine.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d+,\s+\d{4}/)) {
        commentStart = i;
        break;
      }
    }
  }
  if (commentStart === -1) {
    // Try finding from the end - look for "Add Comment" and work backwards
    for (i = lines.length - 1; i > 0; i--) {
      if (lines[i].includes('Add Comment') || lines[i].includes('Enter Comments')) {
        break;
      }
    }
    // Now scan upward to find first username+date pair
    for (var j = Math.max(0, i - 100); j < i; j++) {
      if (lines[j].match(/^\w+$/) && (lines[j+1] || '').match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d+,\s+\d{4}/)) {
        commentStart = j;
        break;
      }
    }
  }

  if (commentStart === -1) return msgs;

  // Parse messages from commentStart
  i = commentStart;
  while (i < lines.length) {
    var user = (lines[i] || '').trim();
    var date = (lines[i + 1] || '').trim();
    if (!user || !date.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d+,\s+\d{4}/)) {
      i++;
      continue;
    }
    // Collect message text (skip "Work Request", "Internal Only", "Service Event" lines)
    var text = '';
    var j = i + 2;
    while (j < lines.length) {
      var line = (lines[j] || '').trim();
      if (line === 'Work Request' || line === 'Internal Only' || line === 'Service Event' || line === 'Vendor') {
        j++;
        continue;
      }
      // If next line looks like a new username+date, stop
      if (line.match(/^\w+$/) && (lines[j + 1] || '').match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d+,\s+\d{4}/)) {
        break;
      }
      if (line === 'Enter Comments. DO NOT enter any personal information.' || line === 'Add Comment') break;
      if (line) text += (text ? ' ' : '') + line;
      j++;
    }
    if (text) {
      msgs.push({ user: user, date: date.replace(/\s*\(.*?\)\s*$/, ''), text: text });
    }
    i = j;
  }
  return msgs;
}


// On-open refresh: which extra WOs the panel keeps. Fresh wins, so a closed
// planned WO drops off. When the per-unit PLANNED search failed
// (_plannedPassOk:false) the IPC handler has already merged the stored row's
// planned WO into fresh; if it could not, keep the panel's own planned card.
// Exported for tests.
export function refreshPatchWRs(unit, fresh){
  var u = unit || {}, f = fresh || {};
  var failedEmpty = f._plannedPassOk === false && !f._plannedWRData
    && !(u._plannedWRData && f.workRequestId && u._plannedWRData.workRequestId === f.workRequestId);
  var sec = f._secondaryWRs || u._secondaryWRs;
  if (f._plannedPassOk === false && Array.isArray(f._secondaryWRs) && Array.isArray(u._secondaryWRs)) {
    var have = {};
    [f.workRequestId].concat(f._secondaryWRs.map(function(s){ return s && s.workRequestId; }))
      .forEach(function(id){ if (id) have[id] = 1; });
    var add = u._secondaryWRs.filter(function(s){ return s && s._wrType === 'planned' && s.workRequestId && !have[s.workRequestId]; });
    if (add.length) sec = f._secondaryWRs.concat(add);
  }
  return {
    _secondaryWRs: sec,
    _plannedWRData: (f._plannedWRData === undefined || failedEmpty) ? u._plannedWRData : f._plannedWRData,
  };
}

// Planned WR card (Repair tab). Exported for tests.
export function plannedWrCardHtml(unit){
  // Planned WR card: shown for PM Failed / Expired Inspection Unavailable units
  // that also have an open Unplanned WR (primary scraped) AND an open Planned WR.
  // unit._plannedWRData is populated by the relay.js second-pass scrape.
  var plannedWRCard='';
  var _pmReasonsRe=/^(PM\s*Failed|Expired\s*Inspection)$/i;
  if(unit._plannedWRData && _pmReasonsRe.test(unit.lifecycleReason||'')){
    var p=unit._plannedWRData;
    var pStateRaw=p.serviceState||'';
    var pStateKey=(p.completed||/clos|complet/i.test(pStateRaw))?'closed':/sour/i.test(pStateRaw)?'sourcing':'open';
    var pFields=[
      p.workRequestId?['WR ID',p.workRequestId]:null,
      (p.alternativeId||p.altId)?['AMZ ID',p.alternativeId||p.altId]:null,
      (function(){var vw=vendorWoOf(p, unit);return vw?['Vendor WO',vw.id,vw.url]:null;})(),
      p.salesforceCase?['SF Case',p.salesforceCase]:null,
      p.serviceCategory?['Category',p.serviceCategory]:null,
      p.totalCost?['Total Cost',p.totalCost]:null,
    ].filter(Boolean);
    plannedWRCard=
      '<div class="dp-section-title dp-section-title--planned">Planned Work Order</div>'+
      '<div class="dp-wo-card dp-wo-card--planned">'+
        '<div class="dp-wo-card__header">'+
          '<span class="dp-wo-card__vendor">'+esc(p.vendor||'Unknown Vendor')+'</span>'+
          '<span class="dp-wo-card__status-pill dp-wo-card__status-pill--'+pStateKey+'">'+esc(pStateRaw||'Open')+'</span>'+
        '</div>'+
        (p.issueDetails?'<div class="dp-wo-card__desc">'+esc(p.issueDetails)+'</div>':'')+
        (pFields.length?'<div class="dp-wo-card__fields">'+pFields.map(function(f){
          return woFieldHtml(f, p);
        }).join('')+'</div>':'')+
        (p.created||p.completed?'<div class="dp-wo-card__dates">'+
          (p.created?'<span>Opened '+fmtDate(p.created)+'</span>':'')+
          (p.completed?'<span>Closed '+fmtDate(p.completed)+'</span>':'')+
        '</div>':'')+
        // FIX (2026-08-17): give the Planned WR its own Split View button too.
        // Its Relay URL is built from _serviceUUID (scrapeServiceByUUID doesn't
        // attach _relayUrl to _plannedWRData the way it does for _secondaryWRs).
        (function(){
          var _plUuid = p._serviceUUID || '';
          if (!_plUuid) return '';
          var _plRelay = 'https://aap-na.corp.amazon.com/v2/service/' + _plUuid;
          var _plOffsite = p.offsiteShopEventUrl || p.asistSrUrl || '';
          return '<div class="dp-wo-card__dates" style="gap:10px;flex-wrap:wrap">' +
            '<button class="dp-split-view-btn" style="font-size:9px;padding:3px 10px"' +
              ' data-secondary-split="1"' +
              ' data-split-left="' + esc(_plRelay) + '"' +
              ' data-split-right="' + esc(_plOffsite) + '">' +
              '🔍 Open in Relay (Split View)</button>' +
          '</div>';
        })()+
        wrCardActionRowHtml(Object.assign({}, p, { workRequestId: p.workRequestId || p._serviceUUID }))+
      '</div>';
  }
  return plannedWRCard;
}

// Secondary WR cards (Repair tab). Skips the WO already shown as the planned
// card so a planned WO in both _plannedWRData and _secondaryWRs renders once.
export function secondaryWrCardsHtml(unit){
  var shownPlannedId = plannedWrCardHtml(unit) ? String((unit._plannedWRData||{}).workRequestId||'') : '';
  // ── secondary WR cards (multi-WR pass) ──────────────────────────────────
  // One card per entry in unit._secondaryWRs, styled same as plannedWRCard.
  var secondaryWRCards = '';
  if (Array.isArray(unit._secondaryWRs) && unit._secondaryWRs.length) {
    unit._secondaryWRs.forEach(function(p) {
      if (shownPlannedId && String(p.workRequestId||'') === shownPlannedId) return;
      var pStateRaw  = p.serviceState || '';
      var pStateKey  = (p.completed || /clos|complet/i.test(pStateRaw)) ? 'closed'
                     : /sour/i.test(pStateRaw) ? 'sourcing' : 'open';
      var pTypeLabel = p._wrType === 'planned' ? 'Planned' : 'Unplanned';
      var pFields = [
        p.workRequestId          ? ['WR ID',      p.workRequestId]          : null,
        (p.alternativeId||p.altId)?['AMZ ID',     p.alternativeId||p.altId] : null,
        (function(){ var vw = vendorWoOf(p, unit); return vw ? ['Vendor WO', vw.id, vw.url] : null; })(),
        p.salesforceCase         ? ['SF Case',    p.salesforceCase]         : null,
        p.serviceCategory        ? ['Category',   p.serviceCategory]        : null,
        p.totalCost              ? ['Total Cost', p.totalCost]              : null,
      ].filter(Boolean);
      secondaryWRCards +=
        '<div class="dp-section-title dp-section-title--planned">' + pTypeLabel + ' Work Order</div>' +
        '<div class="dp-wo-card dp-wo-card--planned">' +
          '<div class="dp-wo-card__header">' +
            '<span class="dp-wo-card__vendor">' + esc(p.vendor || 'Unknown Vendor') + '</span>' +
            '<span class="dp-wo-card__status-pill dp-wo-card__status-pill--' + pStateKey + '">' + esc(pStateRaw || 'Open') + '</span>' +
          '</div>' +
          (p.issueDetails ? '<div class="dp-wo-card__desc">' + esc(p.issueDetails) + '</div>' : '') +
          (pFields.length ? '<div class="dp-wo-card__fields">' + pFields.map(function(f) {
            return woFieldHtml(f, p);
          }).join('') + '</div>' : '') +
          ((p.created || p.completed) ? '<div class="dp-wo-card__dates">' +
            (p.created   ? '<span>Opened ' + fmtDate(p.created)   + '</span>' : '') +
            (p.completed ? '<span>Closed ' + fmtDate(p.completed) + '</span>' : '') +
          '</div>' : '') +
          (function() {
            // FIX (2026-08-17): two bugs on secondary/multi-WR cards —
            //  (1) "Open in Relay ↗" used data-ext-url (opened an EXTERNAL
            //      window), never the split view.
            //  (2) The Split View button only rendered when an OFFSITE url
            //      existed, so a secondary WR with a Relay link but no offsite
            //      (e.g. 921126's planned APU WR) got NO Split View option.
            // Now: Split View is available whenever _relayUrl exists (offsite
            // optional — _openInlineSplit handles a missing right pane), and
            // "Open in Relay ↗" opens the split view too. The offsite link (if
            // any) stays as its own external link.
            if (!p._relayUrl) return '';
            var _pOffsite = p.offsiteShopEventUrl || p.asistSrUrl || '';
            var _pLabel   = p.asistLabel || p.offsiteShopEvent || 'ASIST';
            return '<div class="dp-wo-card__dates" style="gap:10px;flex-wrap:wrap">' +
              '<button class="dp-split-view-btn" style="font-size:9px;padding:3px 10px"' +
                ' data-secondary-split="1"' +
                ' data-split-left="' + esc(p._relayUrl) + '"' +
                ' data-split-right="' + esc(_pOffsite) + '">' +
                '🔍 Open in Relay (Split View)</button>' +
              (_pOffsite ? ' <a class="dp-wo-card__relay-link" href="#" data-ext-url="' + esc(_pOffsite) + '">' + esc(_pLabel) + ' ↗</a>' : '') +
            '</div>';
          })() +
          wrCardActionRowHtml(p) +
        '</div>';
    });
  }
  return secondaryWRCards;
}

// "Pull DTNA" button for the Offsite Event card (user-initiated DTNA Service
// Tracker read via window.dtna.pullUnit). Shown for a DTNA case URL, or with no
// offsite URL when the unit is a Freightliner / Daimler / Western Star; else ''.
var _DTNA_CASE_URL_RE=/^https?:\/\/dtna\.my\.site\.com\/Servicetracker\/s\/case\/[A-Za-z0-9]+/i;
var _DTNA_MAKE_RE=/freightliner|daimler|western\s*star|dtna/i;
export function dtnaPullButtonHtml(unit, offsiteUrl){
  var u=unit||{};
  var id=String(u.equipmentId==null?'':u.equipmentId).trim();
  if(!id) return '';
  var url=String(offsiteUrl||'');
  var show=url?_DTNA_CASE_URL_RE.test(url):_DTNA_MAKE_RE.test(String(u.vendor||'')+' '+String(u.make||''));
  if(!show) return '';
  return '<button type="button" class="dp-dtna-pull-btn" data-dtna-pull="'+escAttr(id)+'" title="Pull this unit\'s DTNA Service Tracker case (comments, status, repair order)">\u2b07 Pull DTNA</button>';
}

// Exported for tests.
export function renderRepairPane(unit){
  // Repair Timeline state for this render (design §15.3/§15.6): structured when window.fleet.rtGet
  // answers with an episode, else legacy (today's list). A cached payload paints synchronously.
  var _rtSt = _rtNewState(unit);
  var _rtPaintPayload = _rtSt.mode === 'structured' ? _rtSt.payload : null;
  // ── WR summary card ────────────────────────────────────────────────────────
  var hasRelay=unit.relaySynced&&(unit.vendor||unit.issueDetails||unit.workRequestId);
  var woCard='';
  if(hasRelay){
    var statusRaw=unit.serviceState||unit.status||(unit.completed?'Completed':'')||'';
    // Check unit.completed too (not just the raw state text) -- Relay's "State"
    // label doesn't always literally say "Closed"; it may say "Completed", which
    // didn't match the old 'clos'-only substring check and always fell through
    // to 'open' even for finished work orders.
    var statusKey=(unit.completed||/clos|complet/i.test(statusRaw))?'closed':/sour/i.test(statusRaw)?'sourcing':'open';
    var wrAge=unit.created?Math.floor((Date.now()-new Date(unit.created).getTime())/86400000):null;
    var stale=wrAge>3?'<span class="dp-wo-stale">\u26a0 '+wrAge+'d</span>':'';

    var fields=[
      unit.workRequestId?['WR ID',unit.workRequestId]:null,
      (unit.alternativeId||unit.altId)?['AMZ ID',unit.alternativeId||unit.altId]:null,
      (function(){var vw=vendorWoOf(unit);return vw?['Vendor WO',vw.id,vw.url]:null;})(),
      unit.salesforceCase?['SF Case',unit.salesforceCase]:null,
      unit.createdBy?['Created By',unit.createdBy]:null,
      unit.needBy?['Need By',unit.needBy]:null,
      unit.serviceCategory?['Category',unit.serviceCategory]:null,
      unit.integratedMethod?['Method',unit.integratedMethod]:null,
      unit.program?['Program',unit.program]:null,
      unit.totalCost?['Total Cost',unit.totalCost]:null,
    ].filter(Boolean);

    // Reason → Status → Work Done in one .dp-wo-cause-block (design §4/§5); replaced whole on every
    // structured payload so the Reason line upgrades to the dealer diagnosis.
    var causeBlock=causeBlockHtml(unit, _rtPaintPayload);

    woCard='<div class="dp-wo-card">'+
      '<div class="dp-wo-card__header">'+
        '<span class="dp-wo-card__vendor">'+esc(unit.vendor||'Unknown Vendor')+'</span>'+
        (unit.subVendor&&unit.subVendor!==unit.vendor?'<span class="dp-wo-card__subvendor">'+esc(unit.subVendor)+'</span>':'')+
        '<span class="dp-wo-card__status-pill dp-wo-card__status-pill--'+statusKey+'">'+esc(statusRaw||'Open')+'</span>'+
        stale+
      '</div>'+
      ((unit.savedRepairStatus||unit.savedPrimaryComponent)?'<div class="dp-wo-card__ai-tags">'+
        (unit.savedRepairStatus?'<span class="dp-ai-tag dp-ai-tag--status"'+(aiStatusTagHidden(unit.savedRepairStatus,_rtPaintPayload)?' hidden':'')+'>\uD83D\uDD27 '+esc(unit.savedRepairStatus)+'</span>':'')+
        (unit.savedPrimaryComponent?'<span class="dp-ai-tag dp-ai-tag--component">\u2699\uFE0F '+esc(unit.savedPrimaryComponent)+'</span>':'')+
      '</div>':'')+
      ((unit.issueSummary||unit.issueDetails)?'<div class="dp-wo-card__desc">'+(unit.issueSummary?'<span class="dp-orcha-badge">\uD83E\uDDE0</span> '+esc((unit.issueSummary||'').split('TIMELINE:')[0].split('\\n')[0].substring(0,200)):esc(unit.issueDetails))+'</div>':'')+
      causeBlock+
      (fields.length?'<div class="dp-wo-card__fields">'+fields.map(function(f){return woFieldHtml(f, unit);}).join('')+'</div>':'')+
      (unit.created||unit.completed?'<div class="dp-wo-card__dates">'+
        (unit.created?'<span>Opened '+fmtDate(unit.created)+'</span>':'')+
        (unit.completed?'<span>Closed '+fmtDate(unit.completed)+'</span>':'')+
      '</div>':'')+
      wrCardActionRowHtml(unit)+
      decisivReplyButtonHtml(unit)+
    '</div>';
  } else {
    woCard='<div class="dp-empty-state"><span class="dp-empty-state__icon">\ud83d\udcc2</span>No Relay WR data</div>';
  }

  // ── work duration bar ──────────────────────────────────────────────────────
  var plannedWRCard = plannedWrCardHtml(unit);
  var secondaryWRCards = secondaryWrCardsHtml(unit);

  var durBar=workDurationBar(unit);

  // ── Conversation → vertical timeline ──────────────────────────────────────
  // parseConvo removed — AI timeline is the only source of truth
  _allConvoMsgs = [];
  // === ORCHA REPAIR TIMELINE (Source of Truth) ===
  // Carrier-facing backstop: the displayed timeline is the "official" status
  // view, so scrub personal names + dollar amounts here too (the AI timeline
  // already avoids them by construction; this catches any that slip through).
  // Keeps vendor/company names, locations, case numbers, parts, dates. The raw
  // "Dealer comments (offsite)" block (_renderAsistContent) is left untouched.
  // legacyItemsHtml (repair-timeline-logic.js) is the single legacy item builder: redacted display,
  // raw line in data-entry, only the length and '[no update logged]' filters (design §15.6).
  var timelineHtml = '';

  // The add button + input row + timeline container must ALWAYS render, even when
  // no AI timeline exists yet (e.g. Orcha deep-scan hasn't run, or an AI call failed
  // due to a token/quota limit). Manual entries are immutable truth and must be
  // addable at any time -- they should never be gated behind AI availability.
  var tlBody = _rtPaintPayload ? _rtStructuredBodyHtml(_rtSt, _rtPaintPayload) : _rtLegacyBodyHtml(unit.repairTimeline || '');

  // No WR card but the unit is down: the Reason / Status / Work Done block stands on its own above the timeline.
  var standaloneCause = (!hasRelay && (_rtUnitDown(unit) || (_rtPaintPayload && _rtPaintPayload.episode))) ? causeBlock || causeBlockHtml(unit, _rtPaintPayload) : '';

  timelineHtml = standaloneCause +
    '<div class="dp-section-title">\uD83E\uDDE0 Repair Timeline <span class="dp-section-count">' + tlBody.count + ' events</span><button class="dp-tl-add-btn" id="dp-tl-add" title="Add entry">+</button></div>' +
    '<div id="dp-tl-input-row" class="dp-tl-input-row" style="display:none"><input id="dp-tl-input" class="dp-tl-input" type="text" placeholder="Type update... (saved immediately)"/><button id="dp-tl-submit" class="dp-tl-submit-btn">Add</button></div>' +
    '<div class="dp-orcha-timeline">' + tlBody.html + '</div>';

  // FIX: was `unit.asistSrUrl||unit.savedOffsiteUrl||unit.offsiteShopEventUrl` --
  // asistSrUrl is the ORIGINAL Volvo ASIST service_request URL (e.g.
  // .../service_requests/975426), always populated once enrichment has ever
  // run once, and it was checked FIRST -- so Split View kept opening the
  // stale SR page forever, no matter how well asist_enrich.js's upgrade
  // chase worked. savedOffsiteUrl/offsiteShopEventUrl hold the enrichment's
  // best-known link (Fleet Estimate when found) and must win. asistSrUrl is
  // now only a last-resort fallback if nothing better was ever scraped.
  var offsiteUrl=unit.savedOffsiteUrl||unit.offsiteShopEventUrl||unit.asistSrUrl||'';

  // Split-view button (Relay + Offsite side by side)
  var splitViewBtn = '';
  var relayUrl = unit.serviceUrl || '';
  if (relayUrl || offsiteUrl) {
    splitViewBtn = '<div class="dp-split-view-row"><button class="dp-split-view-btn" id="dp-split-open" title="Open Relay Garage and Offsite side by side">\u{1F50D} Open Split View</button></div>';
  }
  var offsiteLabel=unit.asistLabel||unit.savedOffsiteEvent||unit.offsiteShopEvent||offsiteUrl;
  var src=unit.asistSource||'';
  var scrapedAt=unit.asistScrapedAt||'';
  var staleOffsite=scrapedAt&&(Date.now()-new Date(scrapedAt).getTime())>86400000;
  // Volvo / PACCAR case stage from Decisiv's API (2026-10-28):
  // Arrival > Diagnosis > Approval > Repair > Ready, plus detail + since-when.
  var stageHtml='';
  // Only a stage CONFIRMED by the Decisiv API (offsiteStageSince is set only by
  // the API). A stage guessed from note wording (e.g. 322504 "ready" on 10-28
  // while the case was in diagnosis) is never shown.
  // A DTNA case stage comes from the case record's own status (offsiteStageDetail), with no change time.
  var _dtnaStage=unit.asistSource==='dtna'&&String(unit.offsiteStageDetail||'').trim();
  var _stg=(unit.offsiteStageSince||_dtnaStage)?String(unit.offsiteStage||'').toLowerCase():'';
  var _STAGES=['arrival','diagnosis','approval','repair','ready'];
  var _si=_STAGES.indexOf(_stg);
  if(_si>=0){
    var _steps=_STAGES.map(function(s,i){
      var cls='dp-stage__step'+(i<_si?' dp-stage__step--done':'')+(i===_si?' dp-stage__step--current':'');
      return '<span class="'+cls+'"'+(i===_si?' aria-current="step"':'')+'>'+esc(s.charAt(0).toUpperCase()+s.slice(1))+'</span>';
    }).join('<span class="dp-stage__sep" aria-hidden="true">\u203a</span>');
    var _since='';
    try{ var _sd=new Date(unit.offsiteStageSince); if(unit.offsiteStageSince&&!isNaN(_sd.getTime())) _since=_sd.toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}); }catch(_e){}
    stageHtml='<div class="dp-stage'+(_stg==='ready'?' dp-stage--ready':'')+'" role="group" aria-label="Dealer case stage">'+
      '<div class="dp-stage__steps">'+_steps+'</div>'+
      ((unit.offsiteStageDetail||_since)?'<div class="dp-stage__detail">'+
        esc(unit.offsiteStageDetail||'')+(_since?(unit.offsiteStageDetail?' \u00b7 ':'')+'since '+esc(_since):'')+'</div>':'')+
    '</div>';
  } else if (!unit.offsiteStage && /no status set by the dealer/i.test(String(unit.offsiteStageDetail||''))) {
    // Decisiv API answered: the dealer hasn't set any repair status yet.
    stageHtml='<div class="dp-stage" role="note"><div class="dp-stage__detail">'+esc(unit.offsiteStageDetail)+'</div></div>';
  }
  var dtnaBtn=dtnaPullButtonHtml(unit, offsiteUrl);
  // "Post to DTNA" only when the offsite is a DTNA case (dealer-visible, approval-gated).
  var dtnaPostBtn=offsiteUrl?dtnaPostButtonHtml(unit, offsiteUrl):'';
  // "Change Stage" (forward only) next to it, same rule: DTNA case only, dealer-visible, approval-gated.
  var dtnaStageBtn=offsiteUrl?dtnaStageButtonHtml(unit, offsiteUrl):'';
  var offsiteHtml=offsiteUrl?
    '<div class="dp-section-title">Offsite Event</div>'+
    '<div class="dp-offsite-card">'+
      '<div class="dp-offsite-card__header">'+
        (src?'<span class="dp-offsite-card__src-badge dp-offsite-card__src-badge--'+esc(src)+'">'+esc(src)+'</span>':'')+
        '<a class="dp-offsite-card__link" href="#" data-ext-url="'+esc(offsiteUrl)+'">'+esc(offsiteLabel||offsiteUrl)+' \u2197</a>'+
        (staleOffsite?'<span class="dp-offsite-card__stale">\u26a0 stale</span>':'')+
      '</div>'+
      dtnaBtn+dtnaPostBtn+dtnaStageBtn+
      (unit.dealerName?'<div class="dp-offsite-card__dealer">'+esc(unit.dealerName)+'</div>':'')+
      (scrapedAt?'<div class="dp-offsite-card__ts">Enriched '+fmtDate(scrapedAt)+'</div>':'')+
    '</div>':(dtnaBtn?'<div class="dp-section-title">Offsite Event</div><div class="dp-offsite-card">'+dtnaBtn+'</div>':'');

  
  // Live timeline update (design §15.3): one notes:updated listener, torn down first.
  // Legacy mode rebuilds the list from data.timeline synchronously (redacted display, raw data-entry);
  // structured mode never parses data.timeline: any push is a debounced refetch through rtGet.
  _teardownNotesSub();
  if (window.fleet && window.fleet.onNotesUpdated) {
    _notesUnsub = window.fleet.onNotesUpdated(function(data) {
      if (!data || data.unitId !== unit.equipmentId) return;
      if (_rtSt.mode === 'legacy') {
        if (data.timeline) _rtPaintLegacy(_rtSt, data.timeline);
        return;
      }
      if (data.timeline) _rtSt.lastTimeline = data.timeline;
      if (data.rt && !data.timeline && _rtSt.mode === 'structured' && !(Number(data.rt.rev) > _rtSt.rev)) return;
      if (data.timeline || data.rt) _rtSchedule(_rtSt);
    });
  }
  _rtFetch(_rtSt);

  // Wire the + button and quick-add input
  setTimeout(function() {
    var addBtn = document.getElementById('dp-tl-add');
    var inputRow = document.getElementById('dp-tl-input-row');
    var input = document.getElementById('dp-tl-input');
    var submitBtn = document.getElementById('dp-tl-submit');
    
    if (addBtn && inputRow) {
      addBtn.addEventListener('click', function() {
        inputRow.style.display = inputRow.style.display === 'none' ? 'flex' : 'none';
        if (input) input.focus();
      });
    }
    
    var adding = false;
    async function doAdd() {
      if (!input || !input.value.trim() || adding) return;
      var raw = input.value.trim();
      var now = new Date();
      var dateStr = (now.getMonth()+1).toString().padStart(2,'0') + '/' + now.getDate().toString().padStart(2,'0');
      var entry = dateStr + ' - ' + raw;
      
      // Save first (truth - user typed it), awaited (design §15.5). No AI call in this path, so it
      // works even when Orcha token quota is exhausted. On failure the input keeps the text, a toast
      // explains, and nothing is added to the DOM.
      adding = true;
      var res;
      try {
        res = (window.fleet && window.fleet.addTimeline)
          ? await window.fleet.addTimeline(unit.equipmentId, entry)
          : { ok: false, error: 'timeline storage unavailable' };
      } catch (e) { res = { ok: false, error: (e && e.message) || 'error' }; }
      adding = false;
      if (!res || res.ok === false) {
        toast.show('error', 'Not saved: ' + String((res && (res.error || res.code)) || 'unknown error'), 5000);
        return;
      }
      // Time + author for the structured manual event (rt_manual_meta). The entry is already saved,
      // so a failure here only costs the time of day.
      if (window.fleet && typeof window.fleet.rtNoteManual === 'function') {
        try { await window.fleet.rtNoteManual(unit.equipmentId, entry); } catch (_) {}
      }
      
      // Show immediately in UI
      var tlEl = document.querySelector('.dp-orcha-timeline');
      var listEl = _rtSt.mode === 'structured' ? document.querySelector('.dp-rt-list') : null;
      if (listEl) {
        var emptyRt = tlEl && tlEl.querySelector('.dp-empty-state--tl');
        if (emptyRt) emptyRt.remove();
        // A local manual event at the top; the refetch the notes:updated push triggers replaces it
        // with the stored one (data-rt-local items are always dropped by the next payload).
        _rtInsert(listEl, 'afterbegin', eventItemHtml({ kind: 'manual', at: now.getTime(), atPrecision: 'minute', source: 'manual',
          sourceLabel: 'Manual \u00b7 Amazon', verification: 'Manual', actorSide: 'ours', headline: raw, entry: entry }, { local: true }));
      } else if (tlEl) {
        var emptyState = tlEl.querySelector('.dp-empty-state--tl');
        if (emptyState) emptyState.remove();
        tlEl.innerHTML += '<div class="dp-tl3-item dp-tl3-dot--ai" style="border-left-color:#f0a800" data-entry="' + encodeURIComponent(entry) + '"><span class="dp-tl3-date">' + dateStr + '</span><span class="dp-tl3-dash"> \u2014 </span><span class="dp-tl3-text">' + esc(redactForSharing(raw)) + '</span><span class="dp-tl3-actions"><button class="dp-tl3-edit-btn" title="Edit">\u270f</button><button class="dp-tl3-hide-btn" title="Hide">\u2715</button></span></div>';
      }
      var countEl = document.querySelector('.dp-section-count');
      if (countEl) countEl.textContent = ((parseInt(countEl.textContent, 10) || 0) + 1) + ' events';
      
      input.value = '';
      inputRow.style.display = 'none';
    }
    
    if (submitBtn) submitBtn.addEventListener('click', doAdd);
    if (input) input.addEventListener('keydown', function(e) { if (e.key === 'Enter') doAdd(); });

    // ── Hide / edit / details / Show more ─────────────────────────────────
    // Delegated on the container (not per-item) so it keeps working after
    // live rebuilds and payload patches replace items -- a per-item listener
    // would be silently lost on every such rebuild. Items with data-entry
    // (legacy lines, manual / email events) go through the legacy notes IPC
    // with the raw line; items with only data-ev (structured events) go
    // through rtHideEvent / rtEditEvent (design §15.3).
    var tlContainerEl = document.querySelector('.dp-orcha-timeline');
    if (tlContainerEl && !tlContainerEl._hideEditWired) {
      tlContainerEl._hideEditWired = true;
      tlContainerEl.addEventListener('click', function(e) {
        if (e.target.closest('.dp-rt-more')) { _rtShowMore(_rtSt, e.target.closest('.dp-rt-more')); return; }
        var item = e.target.closest('.dp-tl3-item');
        if (!item) return;
        if (e.target.closest('.dp-rt-details-btn')) { _rtToggleDetails(item, e.target.closest('.dp-rt-details-btn')); return; }
        var hasEntry = item.hasAttribute('data-entry');
        var evId = item.getAttribute('data-ev') || '';
        if (!hasEntry && !evId) return;
        var rawEntry = decodeURIComponent(item.dataset.entry || '');
        var fleet = window.fleet || {};

        if (e.target.closest('.dp-tl3-hide-btn')) {
          if (!window.confirm('Hide this timeline entry? This cannot be undone from the UI.')) return;
          // Hidden while the save runs; restored with a toast when it fails.
          item.hidden = true;
          var hideP = hasEntry
            ? (fleet.hideTimeline ? fleet.hideTimeline(unit.equipmentId, rawEntry) : Promise.resolve({ ok: false, error: 'unavailable' }))
            : (fleet.rtHideEvent ? fleet.rtHideEvent(unit.equipmentId, evId) : Promise.resolve({ ok: false, error: 'unavailable' }));
          Promise.resolve(hideP).then(function(r) {
            if (r && r.ok === false) throw new Error(r.error || r.code || 'not saved');
            item.remove();
            var cEl = document.querySelector('.dp-section-count');
            if (cEl) cEl.textContent = Math.max(0, (parseInt(cEl.textContent, 10) || 1) - 1) + ' events';
          }).catch(function(err) {
            item.hidden = false;
            toast.show('error', 'Not hidden: ' + ((err && err.message) || 'error'), 5000);
          });
          return;
        }

        if (e.target.closest('.dp-tl3-edit-btn')) {
          var currentText;
          if (hasEntry) currentText = rawEntry.replace(/^\d{2}\/\d{2}\s*[-\u2013]\s*/, '');
          else { var headEl = item.querySelector('.dp-rt-ev__head'); currentText = headEl ? headEl.textContent : ''; }
          item._rtOrig = item.innerHTML;
          item.innerHTML =
            '<input class="dp-tl-input dp-tl3-edit-input" type="text" value="' + esc(currentText).replace(/"/g, '&quot;') + '"/>' +
            '<button class="dp-tl-submit-btn dp-tl3-edit-save">Save</button>' +
            '<button class="dp-tl-submit-btn dp-tl3-edit-cancel" style="background:transparent;color:var(--mut);margin-left:4px">Cancel</button>';
          var inputEl = item.querySelector('.dp-tl3-edit-input');
          if (inputEl) { inputEl.value = currentText; inputEl.focus(); if (inputEl.select) inputEl.select(); inputEl.addEventListener('keydown', function(ke){ if (ke.key === 'Enter') item.querySelector('.dp-tl3-edit-save').click(); if (ke.key === 'Escape') item.querySelector('.dp-tl3-edit-cancel').click(); }); }
          return;
        }

        if (e.target.closest('.dp-tl3-edit-save')) {
          var inputEl2 = item.querySelector('.dp-tl3-edit-input');
          var newVal = inputEl2 ? String(inputEl2.value || '').trim() : '';
          if (!newVal || item._rtSaving) return;
          item._rtSaving = true;
          var orig = item._rtOrig || '';
          var editP = hasEntry
            ? (fleet.editTimeline ? fleet.editTimeline(unit.equipmentId, rawEntry, newVal) : Promise.resolve({ ok: false, error: 'unavailable' }))
            : (fleet.rtEditEvent ? fleet.rtEditEvent(unit.equipmentId, evId, newVal) : Promise.resolve({ ok: false, error: 'unavailable' }));
          Promise.resolve(editP).then(function(r) {
            item._rtSaving = false;
            if (r && r.ok === false) throw new Error(r.error || r.code || 'not saved');
            if (evId && hasEntry) {
              // Manual / email event: the new text arrives as a new manual event on the refetch.
              item.remove();
              return;
            }
            if (evId) {
              item.innerHTML = orig;
              var h = item.querySelector('.dp-rt-ev__head');
              if (h) h.textContent = redactForSharing((r && r.headline) || newVal);
              return;
            }
            var dm = rawEntry.match(/^(\d{2}\/\d{2})\s*[-\u2013]\s*/);
            var nowD = new Date();
            var todayStr = dm ? dm[1] : ((nowD.getMonth()+1).toString().padStart(2,'0') + '/' + nowD.getDate().toString().padStart(2,'0'));
            var newFullLine = todayStr + ' - ' + newVal;
            item.setAttribute('data-entry', encodeURIComponent(newFullLine));
            item.innerHTML = '<span class="dp-tl3-date">' + esc(todayStr) + '</span><span class="dp-tl3-dash"> \u2014 </span><span class="dp-tl3-text">' + esc(redactForSharing(newVal)) + '</span>' +
              '<span class="dp-tl3-actions"><button class="dp-tl3-edit-btn" title="Edit">\u270f</button><button class="dp-tl3-hide-btn" title="Hide">\u2715</button></span>';
          }).catch(function(err) {
            item._rtSaving = false;
            item.innerHTML = orig;
            toast.show('error', 'Not saved: ' + ((err && err.message) || 'error'), 5000);
          });
          return;
        }

        if (e.target.closest('.dp-tl3-edit-cancel')) {
          item.innerHTML = item._rtOrig || '';
          return;
        }
      });
    }
  }, 200);

  // Wire split-view button — opens inline webviews in main content area
  setTimeout(function() {
    var btn = document.getElementById('dp-split-open');
    if (btn) btn.addEventListener('click', function() {
      var rUrl = unit.serviceUrl || '';
      var oUrl = offsiteUrl || '';
      window.__splitUnit = unit;
      // LIVE REFRESH ON OPEN: kick a forced single-unit Relay + Offsite re-scrape
      // (+ canonical re-reason) so the drafts reflect the latest updates, not the
      // last full-sync snapshot. Non-blocking: the panes open immediately with
      // cached drafts; _injectAISplitDraft awaits this promise (window.__splitRefresh)
      // before drafting, then shows a "live-refreshed" draft. Guarded + graceful:
      // on failure/timeout the cached draft stands. Bounded so a hung scrape
      // never blocks the pane forever.
      try {
        if (window.relay && window.relay.refreshUnit) {
          var _rp = window.relay.refreshUnit(unit.equipmentId, { force: true, reconcile: true })
            .then(function (r) { return (r && r.ok) ? r : null; })
            .catch(function () { return null; });
          // Cap the wait so panes don't hang on a slow/failed scrape.
          window.__splitRefresh = Promise.race([
            _rp,
            new Promise(function (res) { setTimeout(function () { res(null); }, 35000); })
          ]);
        } else {
          window.__splitRefresh = Promise.resolve(null);
        }
      } catch (_e) { window.__splitRefresh = Promise.resolve(null); }
      _openInlineSplit(rUrl, oUrl, unit.equipmentId);
    });

    // "Pull DTNA" (Offsite Event card): one user-initiated pull, no auto retry.
    // The refreshed row arrives through the normal fleet:data partial merge.
    document.querySelectorAll('[data-dtna-pull]').forEach(function(dBtn) {
      if (dBtn._dtnaWired) return;
      dBtn._dtnaWired = true;
      dBtn.addEventListener('click', async function() {
        var dt = (typeof window !== 'undefined' && window.dtna) || null;
        if (!dt || typeof dt.pullUnit !== 'function') { toast.show('warn', 'DTNA is not available in this build', 4000); return; }
        if (dBtn.disabled) return;
        dBtn.disabled = true;
        dBtn.textContent = 'Pulling\u2026';
        try {
          var r = await dt.pullUnit({ equipmentId: unit.equipmentId });
          if (r && r.ok && r.commentsStale) {
            toast.show('warn', 'DTNA: comment read failed; kept the ' + (r.commentCount || 0) + ' comments from your last pull', 5000);
          } else if (r && r.ok && r.commentsCode) {
            toast.show('info', 'DTNA case pulled; no comments readable', 4000);
          } else if (r && r.ok) {
            toast.show('success', 'DTNA: ' + (r.commentCount || 0) + ' comments pulled', 3000);
          } else if (r && r.code === 'DTNA_SIGNIN_REQUIRED') {
            toast.show('warn', 'DTNA sign-in needed \u2014 opening the sign-in window', 4000);
            try { if (typeof dt.login === 'function') Promise.resolve(dt.login()).catch(function() {}); } catch (_e) {}
          } else if (r && r.code === 'DTNA_NON_DTNA_OFFSITE') {
            toast.show('warn', 'This unit\'s offsite event is not a DTNA case', 4000);
          } else if (r && r.code === 'DTNA_CASE_NOT_FOUND') {
            toast.show('warn', 'No DTNA case found for this unit', 4000);
          } else {
            toast.show('warn', 'DTNA pull failed (' + String((r && r.code) || 'unknown') + ')', 4000);
          }
        } catch (_e) {
          toast.show('warn', 'DTNA pull failed', 4000);
        } finally {
          dBtn.disabled = false;
          dBtn.textContent = '\u2b07 Pull DTNA';
        }
      });
    });

    // "Post to DTNA" (Offsite Event card): opens the compose modal; the post itself
    // always goes through the write gate's approval modal (dealer-visible).
    document.querySelectorAll('[data-dtna-post]').forEach(function(pBtn) {
      if (pBtn._dtnaPostWired) return;
      pBtn._dtnaPostWired = true;
      pBtn.addEventListener('click', function() {
        var dt = (typeof window !== 'undefined' && window.dtna) || null;
        if (!dt || typeof dt.postComment !== 'function') { toast.show('warn', 'DTNA is not available in this build', 4000); return; }
        var caseId = pBtn.getAttribute('data-dtna-case');
        import('./dtna-actions.js').then(function(m) {
          m.openDtnaCommentModal(unit, { caseId: caseId }, { modal: modal, toast: toast, bridge: dt, confirm: function(msg) { return window.confirm(msg); } });
        }).catch(function(e) { toast.show('error', 'Could not open: ' + ((e && e.message) || 'unknown'), 4000); });
      });
    });

    // "Change Stage" (Offsite Event card): forward-only picker; the change itself
    // always goes through the write gate's approval modal (dealer-visible).
    document.querySelectorAll('[data-dtna-stage]').forEach(function(sBtn) {
      if (sBtn._dtnaStageWired) return;
      sBtn._dtnaStageWired = true;
      sBtn.addEventListener('click', function() {
        var dt = (typeof window !== 'undefined' && window.dtna) || null;
        if (!dt || typeof dt.changeStage !== 'function') { toast.show('warn', 'DTNA is not available in this build', 4000); return; }
        var caseId = sBtn.getAttribute('data-dtna-case');
        import('./dtna-stage-actions.js').then(function(m) {
          return m.openDtnaStageModal(unit, { caseId: caseId }, { modal: modal, toast: toast, bridge: dt, confirm: function(msg) { return window.confirm(msg); } });
        }).catch(function(e) { toast.show('error', 'Could not open: ' + ((e && e.message) || 'unknown'), 4000); });
      });
    });
  }, 100);

  return '<div class="dp-pane active" id="dp-pane-repair">'+
    // Dealer case stage sits at the top so it's visible without scrolling.
    (stageHtml?'<div class="dp-section-title">Dealer Case Stage</div>'+stageHtml:'')+
    '<div class="dp-section-title">Work Request</div>'+woCard+plannedWRCard+secondaryWRCards+splitViewBtn+durBar+timelineHtml+offsiteHtml+
  '</div>';
}

// ── intel pane ────────────────────────────────────────────────────────────────
function renderIntelPane(unit){
  var risk=parseInt(unit.riskScore,10)||0;
  var rCls=risk>=70?'high':risk>=40?'medium':'low';

  // risk dial SVG
  var dialHtml='';
  if(risk){
    var C=(2*Math.PI*28).toFixed(1);
    var offset=(C-(risk/100)*parseFloat(C)).toFixed(1);
    var sc=risk>=70?'var(--red)':risk>=40?'var(--ylw)':'var(--grn)';
    dialHtml='<div class="dp-risk-wrap">'+
      '<div class="dp-risk-dial">'+
        '<svg viewBox="0 0 72 72">'+
          '<circle cx="36" cy="36" r="28" fill="none" stroke="var(--el)" stroke-width="6"/>'+
          '<circle cx="36" cy="36" r="28" fill="none" stroke="'+sc+'" stroke-width="6" stroke-dasharray="'+C+'" stroke-dashoffset="'+offset+'" stroke-linecap="round" transform="rotate(-90 36 36)"/>'+
        '</svg>'+
        '<div class="dp-risk-dial__num dp-risk-dial__num--'+rCls+'">'+risk+'</div>'+
      '</div>'+
      '<div class="dp-risk-info">'+
        '<div class="dp-risk-label">Uptake Risk Score</div>'+
        '<div class="dp-risk-sub">'+(risk>=70?'High — maintenance recommended':risk>=40?'Moderate — monitor closely':'Low risk')+'</div>'+
        (unit.riskLabel?'<div class="dp-risk-sub" style="margin-top:2px">'+esc(unit.riskLabel)+'</div>':'')+
        (unit.lastDataDate?'<div class="dp-risk-sub" style="color:var(--mut);margin-top:4px">Data: '+fmtDate(unit.lastDataDate)+'</div>':'')+
      '</div>'+
    '</div>';
  }

  // subsystems
  var subs=unit.subsystems||[];
  var subsHtml=subs.length?
    '<div class="dp-section-title">Subsystems</div>'+
    subs.map(function(s){
      var v=parseInt(s.score||s.value||s.riskScore,10)||0;
      var c=v>=70?'var(--red)':v>=40?'var(--ylw)':'var(--grn)';
      return '<div class="dp-subsystem-row">'+
        '<span class="dp-subsystem-name">'+esc(s.name||s.system||s.subsystem||'')+'</span>'+
        '<div class="dp-subsystem-bar"><div class="dp-subsystem-fill" style="width:'+v+'%;background:'+c+'"></div></div>'+
        '<span class="dp-subsystem-val" style="color:'+c+'">'+v+'</span>'+
      '</div>';
    }).join(''):'' ;

  // insights
  var insights=unit.insightsList||[];
  var insHtml=insights.length?
    '<div class="dp-section-title">Insights <span class="dp-section-count">'+insights.length+'</span></div>'+
    insights.map(function(ins){
      var subsystem=ins.subsystem||'';
      var type=ins.type||ins.insightType||'';
      var status=ins.status||'';
      var since=ins.firstSeen||ins.firstDetected||'';
      var last=ins.lastSeen||ins.lastDetected||'';
      var mf=ins.maintenanceFactor||'';
      return '<div class="dp-insight-card">'+
        '<div class="dp-insight-card__header">'+
          (subsystem?'<span class="dp-insight-card__type">'+esc(subsystem)+'</span>':'')+
          (type?'<span class="dp-insight-card__sub">'+esc(type)+'</span>':'')+
          (status?'<span class="dp-insight-card__status dp-insight-card__status--'+esc(status.toLowerCase())+'">'+esc(status)+'</span>':'')+
          (ins.url?'<a class="dp-offsite-card__link" href="#" data-inapp-url="'+esc(ins.url)+'" title="Open insight in app" style="margin-left:auto">\u2197</a>':'')+
        '</div>'+
        (ins.title?'<div class="dp-insight-card__title">'+esc(ins.title)+'</div>':'')+
        (ins.summary?'<div class="dp-insight-card__summary">'+esc(ins.summary)+'</div>':'')+
        // guidance and recommended both derive from the same Uptake field
        // (meta.recommendedAction), so render ONLY ONE to avoid the duplicated
        // "Recommended Actions" block. Prefer `recommended`; fall back to
        // `guidance`; and if they ever differ, show guidance separately only
        // when it is NOT identical to recommended.
        ((function(){
          var rec = ins.recommended || ins.guidance || '';
          var g   = ins.guidance || '';
          var out = '';
          if (rec) out += '<div class="dp-insight-card__action">\ud83d\udd27 '+esc(rec)+'</div>';
          if (g && g !== rec && g !== ins.recommended) out += '<div class="dp-insight-card__action">\u27a1 '+esc(g)+'</div>';
          return out;
        })())+
        ((since||last||mf)?'<div class="dp-insight-card__meta">'+
          (since?'<span>First: '+esc(since)+'</span>':'')+
          (last?'<span>Last: '+esc(last)+'</span>':'')+
          (mf?'<span>Factor: '+esc(mf)+'</span>':'')+
        '</div>':'')+
      '</div>';
    }).join(''):
    '<div class="dp-empty-state"><span class="dp-empty-state__icon">\u26a1</span>No Uptake insights</div>';

  // Uptake screenshots — ONE PER INSIGHT. The scraper captures a screenshot per
  // insight into unit.screenshots[] (same order as insightsList). The image is
  // a PNG (its text is NOT selectable), so each screenshot is paired with that
  // insight's COPYABLE text + a Copy button right here — so when you open a
  // screenshot you can grab the exact text you need. Falls back gracefully if
  // there are more/fewer screenshots than insights.
  function _insightText(ins, ix) {
    var L = [];
    L.push('--- Insight ' + (ix + 1) + (ins && ins.title ? ': ' + ins.title : '') + ' ---');
    if (ins) {
      if (ins.subsystem) L.push('Subsystem: ' + ins.subsystem);
      if (ins.type || ins.insightType) L.push('Type: ' + (ins.type || ins.insightType));
      if (ins.status) L.push('Status: ' + ins.status);
      if (ins.firstSeen || ins.firstDetected) L.push('First seen: ' + (ins.firstSeen || ins.firstDetected));
      if (ins.lastSeen || ins.lastDetected) L.push('Last seen: ' + (ins.lastSeen || ins.lastDetected));
      if (ins.maintenanceFactor) L.push('Maintenance factor: ' + ins.maintenanceFactor);
      if (ins.summary) L.push('Summary: ' + ins.summary);
      // guidance/recommended are the same source field — emit once (prefer
      // recommended), and only add guidance if it genuinely differs.
      var _rec = ins.recommended || ins.guidance || '';
      if (_rec) L.push('Recommended: ' + _rec);
      if (ins.guidance && ins.guidance !== _rec && ins.guidance !== ins.recommended) L.push('Guidance: ' + ins.guidance);
      if (ins.url) L.push('Link: ' + ins.url);
    }
    return L.join('\n');
  }
  // Build the per-insight screenshot blocks. An insight may now carry MORE than
  // one chart (fault chart + line/trend chart) in ins.screenshots[]. So iterate
  // INSIGHTS and render each insight's own charts under its text — this keeps
  // the chart↔insight pairing correct even when counts differ. Falls back to
  // the old positional flat unit.screenshots[] for cached data that predates
  // per-insight ins.screenshots[].
  function _shotCardHtml(s) {
    return '<div class="dp-screenshot-card">' +
      '<img class="dp-screenshot-img" data-shot="' + esc(s) + '" style="width:100%;height:auto;min-height:50px;display:block;border-radius:6px;cursor:zoom-in;" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="Uptake screenshot loading..." />' +
      '<div class="dp-screenshot-meta">Loading...</div>' +
    '</div>';
  }
  function _copyHtml(txt) {
    if (!txt) return '';
    return '<details class="dp-insight-copy"><summary>\ud83d\udccb Copy this insight\u2019s text</summary>' +
      '<div class="dp-insight-copy__bar"><button class="detail-panel__btn detail-panel__btn--secondary dp-insight-copy__btn" type="button">Copy</button></div>' +
      '<textarea class="dp-insight-copy__text" readonly rows="' + Math.min(20, Math.max(5, txt.split('\n').length)) + '">' + esc(txt) + '</textarea>' +
    '</details>';
  }
  var perInsightShots = Array.isArray(insights) &&
    insights.some(function (ins) { return ins && Array.isArray(ins.screenshots) && ins.screenshots.length; });

  var shotHtml = '';
  if (perInsightShots) {
    var blocks = [];
    var totalShots = 0;
    insights.forEach(function (ins, ix) {
      var insShots = (ins && Array.isArray(ins.screenshots) ? ins.screenshots : (ins && ins.screenshotPath ? [ins.screenshotPath] : [])).filter(Boolean);
      if (!insShots.length) return;
      totalShots += insShots.length;
      var label = (ins && ins.title) ? ins.title : ('Insight ' + (ix + 1));
      blocks.push(
        '<div class="dp-shot-block">' +
          '<div class="dp-shot-block__title">' + esc(label) + (insShots.length > 1 ? ' <span class="dp-section-count">' + insShots.length + ' charts</span>' : '') + '</div>' +
          insShots.map(_shotCardHtml).join('') +
          _copyHtml(_insightText(ins, ix)) +
        '</div>'
      );
    });
    if (blocks.length) {
      shotHtml = '<div class="dp-section-title">Uptake Screenshots <span class="dp-section-count">' + totalShots + '</span></div>' + blocks.join('');
    }
  } else {
    // Legacy / cached data: positional pairing with the flat unit.screenshots[].
    var shots = Array.isArray(unit.screenshots) ? unit.screenshots.filter(Boolean) : [];
    if (shots.length) {
      shotHtml = '<div class="dp-section-title">Uptake Screenshots <span class="dp-section-count">' + shots.length + '</span></div>' +
        shots.map(function(s, ix) {
          var ins = insights[ix] || null;
          var label = (ins && ins.title) ? ins.title : ('Insight ' + (ix + 1));
          return '<div class="dp-shot-block">' +
            '<div class="dp-shot-block__title">' + esc(label) + '</div>' +
            _shotCardHtml(s) +
            _copyHtml(_insightText(ins, ix)) +
          '</div>';
        }).join('');
    }
  }

  // ask Orcha
  var askHtml='<div class="dp-section-title">Ask Orcha</div>'+
    '<div class="dp-ask-chips">'+
      '<button class="dp-ask-chip" data-q="Is the ETC realistic for this unit?">ETC realistic?</button>'+
      '<button class="dp-ask-chip" data-q="Draft a vendor follow-up message">Draft follow-up</button>'+
      '<button class="dp-ask-chip" data-q="Should I escalate this unit?">Escalate?</button>'+
      '<button class="dp-ask-chip" data-q="Summarize current repair status">Summarize</button>'+
      '<button class="dp-ask-chip" data-q="What parts are likely needed?">Parts needed?</button>'+
    '</div>'+
    '<div class="dp-ask-row"><input id="dp-ask-input" class="dp-ask-input" type="text" placeholder="Ask about this unit..."/><button id="dp-ask-btn" class="detail-panel__btn">Ask</button></div>'+
    '<div id="dp-ai-result" style="display:none" class="dp-ai-result-box"></div>';

  return '<div class="dp-pane" id="dp-pane-intel">'+dialHtml+subsHtml+aperiaTireSectionHtml(unit)+insHtml+shotHtml+askHtml+'</div>';
}

// ── actions pane ──────────────────────────────────────────────────────────────
function renderActionsPane(unit){
  var isUnavail=(unit.lifecycleState||'').toLowerCase().includes('unavail');
  return '<div class="dp-pane" id="dp-pane-actions">'+
    '<div class="dp-section-title">Quick Actions</div>'+
    '<div class="dp-action-grid">'+
      '<button class="dp-action-btn dp-action-btn--primary" id="dp-act-create-wr"><span class="dp-action-btn__icon">\u2795</span>Create WR<span class="dp-action-btn__sub">AAP work request</span></button>'+
      '<button class="dp-action-btn" id="dp-act-dealer-wo"><span class="dp-action-btn__icon">\ud83c\udfe6</span>Dealer WO<span class="dp-action-btn__sub">PACCAR / Volvo / DTNA</span></button>'+
      '<button class="dp-action-btn" id="dp-act-aap"><span class="dp-action-btn__icon">\ud83d\udd17</span>Open AAP<span class="dp-action-btn__sub">Asset page</span></button>'+
      '<button class="dp-action-btn" id="dp-act-lc"><span class="dp-action-btn__icon">\ud83d\udd04</span>Lifecycle<span class="dp-action-btn__sub" id="dp-act-lc-sub" aria-live="polite">'+esc(unit.lifecycleState||'')+'</span></button>'+
      '<button class="dp-action-btn dp-action-btn--notes" id="dp-act-daily-notes"><span class="dp-action-btn__icon">\ud83d\udccb</span>Daily Notes<span class="dp-action-btn__sub">AI note + split view</span></button>'+
      '<button class="dp-action-btn dp-action-btn--orcha" id="dp-act-orcha-deep"><span class="dp-action-btn__icon">\u26a1</span>Orcha Scan<span class="dp-action-btn__sub">AI deep analysis</span></button>'+
    '</div>'+
    // BUG FIX (2026-07-16): the state dropdown below previously offered
// "Available"/"Unavailable" as the two options. "Available" is not a real
// AAP lifecycle state -- the actual AAP asset modal (automated by
// setLifecycle.js) only recognizes 'Active' | 'Unavailable' | 'End of
// Life' | 'Ordered' (confirmed via setLifecycle.js's own docstring +
// working example call). Selecting "Available" would silently fail
// inside the real AAP automation (no matching dropdown option to click),
// and -- compounding with the toast bug fixed a few lines below in
// _wireLifecycleForm -- that failure was being reported to the user as a
// SUCCESS. Fixed to the 4 real AAP states.
'<div id="dp-lc-form" class="dp-lc-form" style="display:none">'+
      '<div id="dp-lc-live" class="dp-lc-row" aria-live="polite" style="font-size:12px;opacity:.85">AAP live: checking…</div>'+
      '<div id="dp-lc-result" class="dp-lc-row" aria-live="polite" style="font-size:12px"></div>'+
      '<div class="dp-lc-row"><select id="dp-lc-state" class="detail-panel__select"><option value="Active">Active</option><option value="Unavailable">Unavailable</option><option value="Ordered">Ordered</option></select>'+
      '<select id="dp-lc-reason" class="detail-panel__select">'+
        '<option value="HEALTHY">Healthy</option>'+
        '<option value="OFFSITE_SHOP_REPAIR">Off-site Shop Repair</option>'+
        '<option value="PM_FAILED">PM Failed</option>'+
        '<option value="PREVENTATIVE_MAINTENANCE">Preventative Maintenance</option>'+
        '<option value="PARTS_DELAY">Parts Delay</option>'+
        '<option value="DAMAGED_MODERATE">Damaged - Moderate</option>'+
        '<option value="SENSOR_DETECTED_DAMAGE">Sensor Detected Damage</option>'+
        '<option value="SAFETY_INSPECTION_POST_ACCIDENT">Safety Inspection Post Accident</option>'+
        '<option value="LICENSE_OR_PERMIT_ISSUE">License or Permit Issue</option>'+
        '<option value="IMPOUNDED_TOW">Impounded / Tow</option>'+
        '<option value="GPS_MALFUNCTIONING">GPS Malfunctioning</option>'+
        '<option value="CAMPAIGN">Campaign</option>'+
      '</select></div>'+
      '<div class="dp-lc-row"><button id="dp-lc-confirm" class="detail-panel__btn">Confirm</button><button id="dp-lc-cancel" class="detail-panel__btn detail-panel__btn--secondary">Cancel</button></div>'+
    '</div>'+ /* close #dp-lc-form — was MISSING, so the final </div> closed this form instead of #dp-pane-actions, leaving the Actions pane open and swallowing the entire History pane inside it (History rendered with offsetHeight 0 = blank). */
    _attachSectionHtml(unit)+
    '<div class="dp-section-title" style="margin-top:10px">Dealer Work Order</div>'+
    '<div id="dp-vnd-ai-suggest" class="dp-vnd-ai-suggest"></div>'+
    '<div id="dp-vendor-section" class="dp-vendor-section"><p class="dp-empty">Loading eligibility\u2026</p></div>'+
    '<div id="dp-vnd-history-strip" class="dp-vnd-history-strip"></div>'+
    // Notes — moved here from the History tab so History stays a clean
    // breakdown record. Same #dp-notes / #dp-save-notes IDs so _wireNotes works.
    '<div class="dp-section-title" style="margin-top:10px">Notes</div>'+
    '<textarea id="dp-notes" class="dp-notes-area" placeholder="Add notes...">'+esc(unit.savedNotes||'')+'</textarea>'+
    '<div class="dp-notes-footer"><button id="dp-save-notes" class="detail-panel__btn">Save</button><span id="dp-notes-saved" class="dp-notes-saved">Saved \u2713</span></div>'+
  '</div>';
}

// ── history pane ──────────────────────────────────────────────────────────────
// Exported for tests and the screenshot harness.
export function renderHistoryPane(unit){
  // Breakdown History — one card per down->up repair cycle, newest first, each
  // with an AI analysis line + a quick AI summary of the unit's pattern at top.
  // Populated async by _wireHistoryPane via window.fleet.breakdownHistory().
  // (Data Sync / Timeline / Notes were removed from here — Notes moved to the
  // Actions tab — so History is purely a clean record of breakdowns by date.)
  return '<div class="dp-pane" id="dp-pane-history">'+
    // ── Repair Intelligence: 12-month deterministic report ──────────────────
    '<div class="dp-ri-controls">'+
      '<div class="dp-ri-btns">'+
        '<button id="dp-ri-build" class="detail-panel__btn" title="Pull the full 365-day repair history from AAP">Build Full History</button>'+
        '<button id="dp-ri-fetch" class="detail-panel__btn detail-panel__btn--ghost" title="Only pull work orders changed since the last sync">Fetch New Data Only</button>'+
        '<button id="dp-ri-ai" class="detail-panel__btn detail-panel__btn--ghost" title="Re-run the AI narrative analysis">Refresh AI Analysis</button>'+
      '</div>'+
      '<div id="dp-ri-status" class="dp-ri-status"></div>'+
    '</div>'+
    '<div id="dp-ri-report" class="dp-ri-report"><div class="dp-empty" style="color:var(--mut);font-style:italic">Loading repair intelligence\u2026</div></div>'+
    // ── Legacy 3-month breakdown cards (kept as a quick recent view) ─────────
    '<div class="dp-section-title" style="margin-top:14px">Recent Breakdowns <span class="dp-section-sub">(last 3 months)</span></div>'+
    '<div id="dp-breakdown-summary" class="dp-breakdown-summary"></div>'+
    '<div id="dp-breakdown-list" class="dp-breakdown-list"><div class="dp-empty" style="color:var(--mut);font-style:italic">Loading breakdown history\u2026</div></div>'+
  '</div>';
}


// ── _runDailyNotesForUnit ──────────────────────────────────────────────────────
// Per-unit Daily Notes: opens split windows (Relay + Offsite) for visual review.
// AI note generation runs automatically during sync — no manual trigger needed.
async function _runDailyNotesForUnit(unit) {
  if (!unit) return;

  const unitId = unit.equipmentId || unit.id || '';
  if (!unitId) { toast.show('warn', 'No unit selected', 2500); return; }

  // NOTE: this action opens the Relay + Offsite split windows — exactly like
  // "Open Split View". It only needs the URLs, NOT an Alt ID. The old
  // `if (!altId) return` gate was blocking it in API mode (the API path doesn't
  // populate alternativeId), even though the URLs were available. Removed so it
  // behaves the same as Split View and proceeds on the URLs alone.

  // Collect URLs
  const relayUrl    = unit.serviceUrl || unit.pageUrl || '';
  let   offsiteUrl  = unit.offsiteShopEventUrl || unit.savedOffsiteUrl || '';
  if (!offsiteUrl && unit.offsiteShopEvent && /^\d+$/.test(String(unit.offsiteShopEvent).trim())) {
    offsiteUrl = 'https://aap-na.corp.amazon.com/v2/offsite-events/' + unit.offsiteShopEvent.trim();
  }

  const hasRelay   = relayUrl   && relayUrl.startsWith('http');
  const hasOffsite = offsiteUrl && offsiteUrl.startsWith('http');

  if (!hasRelay && !hasOffsite) {
    toast.show('warn', unitId + ' — no Relay or Offsite URLs available', 3000);
    return;
  }

  // Open split windows
  if (window.ai && typeof window.ai.openDailyWindows === 'function') {
    try {
      await window.ai.openDailyWindows({ unitId, relayUrl: hasRelay ? relayUrl : '', offsiteUrl: hasOffsite ? offsiteUrl : '' });
      toast.show('info', 'Opened ' + (hasRelay && hasOffsite ? 'Relay + Offsite' : hasRelay ? 'Relay' : 'Offsite') + ' for ' + unitId, 2500);
    } catch (e) {
      toast.show('error', 'Failed to open windows: ' + e.message, 3000);
    }
  } else {
    toast.show('warn', 'Split view not available', 2500);
  }
}


// ── _emitTabContext ──────────────────────────────────────────────────────────
// Tell the screen-context publisher which detail tab is active (assistant
// awareness). Read-only: just reports the current .dp-tab.active.
function _emitTabContext() {
  if (!_panel) return;
  var activeEl = _panel.querySelector('.dp-tab.active');
  var tab = activeEl && activeEl.dataset ? (activeEl.dataset.tab || null) : null;
  bus.emit('ui:unit-tab-change', { unitId: _unit && _unit.equipmentId, tab: tab });
}

// ── _renderUnit ──────────────────────────────────────────────────────────────
function _renderUnit(unit) {
  _unit = unit;
  if (!_panel) return;
  // Make the current unit available to every split-view button (primary,
  // planned, and secondary) so the split header always shows the right unit ID
  // even if the user clicks a secondary/planned split button first.
  window.__splitUnit = unit;
  _teardownVendorBus();

  const isUnavail = (unit.lifecycleState||'').toLowerCase().includes('unavail');
  const risk      = parseInt(unit.riskScore, 10) || 0;

  _panel.innerHTML =
    renderHeader(unit) +
    '<div class="dp-status-band dp-status-band--loading" id="dp-status-band">' +
      '<span class="dp-status-band__icon">&#129504;</span>' +
      '<span class="dp-status-band__text">Analyzing unit status...</span>' +
    '</div>' +
    renderTabs(unit) +
    '<div class="dp-body">' +
      renderRepairPane(unit) +
      renderIntelPane(unit) +
      renderActionsPane(unit) +
      renderHistoryPane(unit) +
    '</div>';

  // ── tab switching ──────────────────────────────────────────────────────────
  _panel.querySelectorAll('.dp-tab').forEach(function(btn) {
    btn.addEventListener('click', function() {
      _panel.querySelectorAll('.dp-tab').forEach(function(t){ t.classList.remove('active'); });
      _panel.querySelectorAll('.dp-pane').forEach(function(p){ p.classList.remove('active'); });
      btn.classList.add('active');
      var pane = document.getElementById('dp-pane-' + btn.dataset.tab);
      if (pane) pane.classList.add('active');
      _emitTabContext();
    });
  });
  // Publish the default tab (computed by renderTabs) for the assistant.
  _emitTabContext();
  try { wireAperiaTires(_panel, unit); } catch (_) {}

  // Load ALL uptake screenshots into Intel tab (one per insight). Each image
  // lazy-loads its PNG as a data URL and opens full-size on click.
  if (_panel && window.files && typeof window.files.readAsDataUrl === 'function') {
    _panel.querySelectorAll('.dp-screenshot-img').forEach(function(img) {
      var shotPath = img.dataset.shot;
      if (!shotPath) return;
      var metaEl = img.parentElement ? img.parentElement.querySelector('.dp-screenshot-meta') : null;
      window.files.readAsDataUrl(shotPath).then(function(d) {
        if (d) {
          img.src = d;
          img.alt = 'Uptake Insight';
          var ts = shotPath.match(/_(\d{13,})\.png$/);
          if (metaEl) metaEl.textContent = ts ? ('Captured: ' + new Date(parseInt(ts[1])).toLocaleString()) : '';
          img.onclick = function() { if (window.files.openUptakeScreenshot) window.files.openUptakeScreenshot(shotPath); };
        } else {
          img.alt = 'Screenshot file not found';
          if (metaEl) metaEl.textContent = 'File not accessible';
        }
      }).catch(function(e) {
        img.alt = 'Error: ' + (e.message || e);
        if (metaEl) metaEl.textContent = 'Load error';
      });
    });
  }


  // ── close ──────────────────────────────────────────────────────────────────
  var closeBtn = document.getElementById('dp-close');
  if (closeBtn) closeBtn.addEventListener('click', close);

  // ── external launchers ─────────────────────────────────────────────────────
  _panel.querySelectorAll('[data-aap-url]').forEach(function(b) {
    b.addEventListener('click', function(){ var u=b.dataset.aapUrl; if(u) window.aap && window.aap.openUrl(u); });
  });
  _panel.querySelectorAll('[data-ext-url]').forEach(function(b) {
    b.addEventListener('click', function(e){ e.preventDefault(); var u=b.dataset.extUrl||b.getAttribute('data-ext-url'); if(u&&window.files) window.files.openExternal(u).catch(function(){}); });
  });

  // In-app openers (e.g. Uptake insight ↗): open inside the app window
  // (partition-aware via aap:open-url) instead of the external browser.
  _panel.querySelectorAll('[data-inapp-url]').forEach(function(b) {
    b.addEventListener('click', function(e){ e.preventDefault(); var u=b.dataset.inappUrl||b.getAttribute('data-inapp-url'); if(u&&window.aap&&window.aap.openUrl) window.aap.openUrl(u).catch(function(){}); });
  });
  // Clickable WR ID fields (WR ID / AMZ ID / SF Case / Vendor WO): one in-app
  // window per link, same opener as data-inapp-url, with zoom opted in.
  wireIdLinks(_panel, function(u, o) { if (window.aap && window.aap.openUrl) return window.aap.openUrl(u, o); });

  // Copy-insight-text button (Intel pane): copy the full insight text block.
  _panel.querySelectorAll('.dp-insight-copy__btn').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var det = btn.closest('.dp-insight-copy');
      var ta = det && det.querySelector('.dp-insight-copy__text');
      var val = ta ? ta.value : '';
      if (!val) return;
      (navigator.clipboard ? navigator.clipboard.writeText(val) : Promise.reject())
        .catch(function(){ try { ta.focus(); ta.select(); document.execCommand('copy'); } catch(_){} });
      var orig = btn.textContent; btn.textContent = '\u2713 Copied';
      setTimeout(function(){ btn.textContent = orig; }, 1500);
    });
  });

  // Split view for secondary ASIST/offsite WR cards
  _panel.querySelectorAll('[data-secondary-split]').forEach(function(b) {
    b.addEventListener('click', function(e) {
      e.preventDefault();
      var leftUrl  = b.dataset.splitLeft  || b.getAttribute('data-split-left')  || '';
      var rightUrl = b.dataset.splitRight || b.getAttribute('data-split-right') || '';
      var unitId   = (window.__splitUnit && window.__splitUnit.equipmentId) || '';
      _openInlineSplit(leftUrl, rightUrl, unitId);
    });
  });

  // ── show all timeline entries ────────────────────────────────────────────
  var moreBtn = document.getElementById('dp-convo-more');
  if (moreBtn) {
    moreBtn.addEventListener('click', function() {
      var el = document.getElementById('dp-convo');
      if (!el) return;
      el.innerHTML = _allConvoMsgs.map(function(m) {
        var isVendor = m.side === 'vendor';
        var dotCls   = isVendor ? 'dp-tl3-dot--vendor' : 'dp-tl3-dot--carrier';
        return '<div class="dp-tl3-item ' + dotCls + '">' +
          (m.date ? '<span class="dp-tl3-date">' + esc(m.date) + '</span>' : '') +
          '<span class="dp-tl3-dash"> - </span>' +
          '<span class="dp-tl3-text">' + esc(m.text) + '</span>' +
        '</div>';
      }).join('');
    });
  }


  // ── notes ──────────────────────────────────────────────────────────────────
  _wireNotes(unit);

  // WR-card Escalate / Add Relay Comment and header Change Lifecycle modals (gated writes only).
  try {
    wireRelayActions(document, unit, { modal, bridge: window.relayWrites, aapApi: window.aapApi,
      confirm: (msg) => window.confirm(msg), toast,
      verifyLifecycle: async (u, st, rs) => lifecycleMatches(await _refreshLiveLC(u), st, rs) });
  } catch (e) { console.warn('[relay-actions] wiring failed:', e && e.message); }

  // ── history tab: 12-month repair intelligence report + controls ───────────
  _wireRepairIntel(unit);
  // ── history tab: 3-month repair history list (recent breakdowns) ──────────
  _wireHistoryPane(unit);

  // ── action buttons (new layout IDs) ───────────────────────────────────────
  var actCreateWR = document.getElementById('dp-act-create-wr');
  if (actCreateWR) actCreateWR.addEventListener('click', function(){ openWRModal(unit); });

  var actAAP = document.getElementById('dp-act-aap');
  if (actAAP) actAAP.addEventListener('click', function(){ if(unit.assetUrl) aap.openUrl(unit.assetUrl); else toast.show('warn','No AAP URL',3000); });

  var actDealerWO = document.getElementById('dp-act-dealer-wo');
  if (actDealerWO) {
    actDealerWO.addEventListener('click', function() {
      // Switch to the Actions tab + scroll to the vendor eligibility panel.
      _panel.querySelectorAll('.dp-tab').forEach(function(t){ t.classList.remove('active'); });
      _panel.querySelectorAll('.dp-pane').forEach(function(p){ p.classList.remove('active'); });
      var at = _panel.querySelector('[data-tab="actions"]');
      var ap = document.getElementById('dp-pane-actions');
      if (at) at.classList.add('active');
      if (ap) ap.classList.add('active');
      _emitTabContext();
      setTimeout(function(){ var s=document.getElementById('dp-vendor-section'); if(s)s.scrollIntoView({behavior:'smooth',block:'start'}); }, 100);

      // Dealer WO automation only supports PACCAR (Kenworth/Peterbilt) and
      // Volvo. For those, open the review modal directly so ONE click gets the
      // popup (previously the tile just scrolled and looked like it did
      // nothing). For any other make (Freightliner/DAIMLER, International,
      // Mack, ...) there is no automated portal flow — say so clearly and open
      // the manual offsite/dealer portal instead of dead-ending.
      var vk = _detectVendorKey(unit);
      if (vk) {
        _startVendorWF(unit, vk);
      } else {
        var mk = (unit.manufacturer || unit.make || 'this make').toString();
        toast.show('info', 'Automated Dealer WO supports PACCAR (Kenworth/Peterbilt) and Volvo only. For ' + mk + ', use the dealer portal manually.', 5000);
        var portalUrl = unit.offsiteShopEventUrl || unit.savedOffsiteUrl || unit.asistSrUrl || '';
        if (portalUrl && window.files && window.files.openExternal) {
          window.files.openExternal(portalUrl).catch(function(){});
        }
      }
    });
  }

  var actLC  = document.getElementById('dp-act-lc');
  var lcForm = document.getElementById('dp-lc-form');
  // Live status on panel open, and again whenever the form is opened.
  _refreshLiveLC(unit);
  if (actLC && lcForm) actLC.addEventListener('click', function(){
    var opening = lcForm.style.display==='none';
    lcForm.style.display = opening?'flex':'none';
    if (opening) { var rl=document.getElementById('dp-lc-result'); if(rl) rl.textContent=''; _refreshLiveLC(unit); }
  });
  var lcCancel = document.getElementById('dp-lc-cancel');
  if (lcCancel && lcForm) lcCancel.addEventListener('click', function(){ lcForm.style.display='none'; });
  var lcConfirm = document.getElementById('dp-lc-confirm');
  if (lcConfirm) {
    lcConfirm.addEventListener('click', async function() {
      if (!unit.assetUrl) { toast.show('warn','No AAP URL',3000); return; }
      var lcState  = (document.getElementById('dp-lc-state')||{}).value;
      var lcReason = ((document.getElementById('dp-lc-reason')||{}).value||'').trim();
      var resEl = document.getElementById('dp-lc-result');
      var reasonLabel = (function(){ var s=document.getElementById('dp-lc-reason'); return s && s.options[s.selectedIndex] ? s.options[s.selectedIndex].text : lcReason; })();
      lcConfirm.disabled=true; lcConfirm.textContent='Saving...';
      if (resEl) { resEl.style.color=''; resEl.textContent='Saving to AAP…'; }
      var r = null;
      try { r = await aap.setLifecycle(unit.equipmentId,unit.assetUrl,lcState,lcReason); }
      catch(e) { r = { success:false, message:e.message }; }
      // Don't trust the save call alone: read the unit back LIVE from AAP and
      // confirm the state (and reason) actually changed.
      lcConfirm.textContent='Confirming…';
      if (resEl) resEl.textContent='Checking AAP to confirm…';
      var live = await _refreshLiveLC(unit);
      var confirmed = lifecycleMatches(live, lcState, lcReason);
      var want = lcState + (lcReason ? ' · ' + reasonLabel : '');
      if (confirmed) {
        toast.show('success', unit.equipmentId + ' confirmed live in AAP: ' + want, 5000);
        if (resEl) { resEl.style.color='var(--ok,#3fb950)'; resEl.textContent='✓ Confirmed live in AAP: ' + liveLifecycleText(live); }
      } else if (live && live.ok) {
        toast.show('error', unit.equipmentId + ': AAP still shows ' + liveLifecycleText(live) + ' — change did not take' + (r && r.message ? ' (' + r.message + ')' : ''), 8000);
        if (resEl) { resEl.style.color='var(--err,#f85149)'; resEl.textContent='✗ Not changed. AAP shows ' + liveLifecycleText(live) + (r && r.message ? ' — ' + r.message : ''); }
      } else {
        toast.show('warn', unit.equipmentId + ': could not confirm in AAP' + (r && r.message ? ' (' + r.message + ')' : '') + ' — check the unit before relying on it', 8000);
        if (resEl) { resEl.style.color='var(--warn,#d29922)'; resEl.textContent='⚠ Unconfirmed: ' + ((r && r.message) || 'live check failed'); }
      }
      lcConfirm.disabled=false; lcConfirm.textContent='Confirm';
    });
  }

  // ── Attach documents to an open WR ───────────────────────────────────────
  _wireAttachToWR(unit);

  // ── Daily Notes for this unit ────────────────────────────────────────────
  var actDailyNotes = document.getElementById('dp-act-daily-notes');
  if (actDailyNotes) {
    actDailyNotes.addEventListener('click', function () { _runDailyNotesForUnit(unit); });
  }

  // Header "Daily" launcher — opens the Relay + Offsite windows (same as the
  // Actions Daily Notes button), just reachable from the top header.
  var launchDaily = document.getElementById('dp-launch-daily');
  if (launchDaily) launchDaily.addEventListener('click', function () { _runDailyNotesForUnit(unit); });

  // S28: Orcha Deep Scan button — on-demand AI analysis for this unit
  var actOrchaDeep = document.getElementById('dp-act-orcha-deep');
  if (actOrchaDeep) {
    actOrchaDeep.addEventListener('click', async function () {
      actOrchaDeep.disabled = true;
      actOrchaDeep.querySelector('.dp-action-btn__sub').textContent = 'Analyzing...';
      try {
        var result = await ai.deepProcess([unit.equipmentId]);
        if (result && result.units && result.units.length > 0) {
          var processed = result.units[0];
          toast.show('success', 'Orcha analyzed ' + unit.equipmentId, 3000);
          // Update the AI result box if present
          var aiResult = document.getElementById('dp-ai-result');
          if (aiResult && processed.issueSummary) {
            aiResult.style.display = 'block';
            aiResult.innerHTML = '<div class="dp-ai-text"><strong>Orcha Deep Scan:</strong><br/>' + _esc(processed.issueSummary) + '</div>';
          }
        } else {
          toast.show('info', 'Orcha scan complete — no new insights', 2500);
        }
      } catch (e) {
        toast.show('error', 'Orcha scan failed: ' + (e.message || 'unknown'), 3000);
      } finally {
        actOrchaDeep.disabled = false;
        actOrchaDeep.querySelector('.dp-action-btn__sub').textContent = 'AI deep analysis';
      }
    });
  }

  // ── ask Orcha (new layout IDs: dp-ask-input, dp-ask-btn, dp-ask-chip) ──────
  var askInput = document.getElementById('dp-ask-input');
  var askBtn   = document.getElementById('dp-ask-btn');
  var aiResult = document.getElementById('dp-ai-result');
  async function _runAsk(q) {
    if (!aiResult) return;
    aiResult.style.display='block';
    aiResult.innerHTML='<span style="color:var(--mut);font-style:italic">⏳ Asking Orcha...</span>';
    try {
      var result = await ai.ask('[Unit: '+unit.equipmentId+'] '+q);
      var text = (result&&result.text)?result.text:JSON.stringify(result,null,2);
      aiResult.innerHTML='<div class="dp-ai-text">'+_esc(text)+'</div><div class="dp-ai-result-footer"><button id="dp-ai-copy" class="detail-panel__btn dp-ai-copy-btn">Copy</button></div>';
      document.getElementById('dp-ai-copy').addEventListener('click',function(){navigator.clipboard.writeText(text).catch(function(){});toast.show('info','Copied',2000);});
    } catch(e) { aiResult.innerHTML='<span style="color:var(--red)">'+_esc(e.message)+'</span>'; }
  }
  if (askBtn&&askInput) {
    askBtn.addEventListener('click',function(){var q=askInput.value.trim();if(q)_runAsk(q);});
    askInput.addEventListener('keydown',function(e){if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();var q=askInput.value.trim();if(q)_runAsk(q);}});
  }
  _panel.querySelectorAll('.dp-ask-chip').forEach(function(chip){
    chip.addEventListener('click',function(){if(askInput)askInput.value=chip.dataset.q||'';_runAsk(chip.dataset.q||'');});
  });

  // ── vendor panel ──────────────────────────────────────────────────────────
  _wireVendorPanel(unit);

  // ── status band AI brief ───────────────────────────────────────────────────
  if (window.ai && window.ai.suggest) {
    window.ai.suggest(unit).then(function(result){
      var bandEl = document.getElementById('dp-status-band');
      if (!bandEl) return;
      // BUG FIX: suggestDropdowns() (src/scrapers/orcha_ws.js) NEVER returns a
      // '.text' field in any code path -- success (AI JSON parsed), local
      // fallback (localClassify when AI is unreachable), or failure. It returns
      // primaryComponent/repairStatus/confidence/reason/noteSuggestion instead.
      // Reading result.text here always evaluated to '', so this status band
      // NEVER updated -- it stayed stuck on 'Analyzing unit status...' forever,
      // 100% of the time, regardless of whether AI was available or not. This
      // silently hid the fact that a working local/offline classifier
      // (localClassify + generateNoteSuggestion, fully deterministic, no AI
      // required) was already running successfully in the background.
      var text = (result && (result.noteSuggestion || result.reason)) || '';
      bandEl.classList.remove('dp-status-band--loading');
      if (text) {
        bandEl.innerHTML = '<span class="dp-status-band__icon">&#129504;</span><span class="dp-status-band__text">'+esc(text)+'</span>';
      } else {
        bandEl.innerHTML = '<span class="dp-status-band__icon">&#9888;</span><span class="dp-status-band__text">AI brief unavailable.</span>';
      }
    }).catch(function(){
      // AI + local fallback both failed to even return -- surface this instead
      // of leaving the band stuck on the loading spinner indefinitely.
      var bandEl = document.getElementById('dp-status-band');
      if (!bandEl) return;
      bandEl.classList.remove('dp-status-band--loading');
      bandEl.innerHTML = '<span class="dp-status-band__icon">&#9888;</span><span class="dp-status-band__text">AI brief unavailable -- Orcha unreachable.</span>';
    });
  }
}

// ── _wireRepairIntel ─────────────────────────────────────────────────────────
// Drives the 12-month Fleet Repair Intelligence report in the History tab:
// loads the cached deterministic report (window.repairIntel.get), renders the
// executive summary + repeat-failure groups + timeline, and wires the three
// controls (Build Full History / Fetch New Data Only / Refresh AI Analysis).
// Nothing here is AI — the numbers are deterministic; AI only adds narrative.
function _wireRepairIntel(unit) {
  var reportEl = document.getElementById('dp-ri-report');
  var statusEl = document.getElementById('dp-ri-status');
  var btnBuild = document.getElementById('dp-ri-build');
  var btnFetch = document.getElementById('dp-ri-fetch');
  var btnAi    = document.getElementById('dp-ri-ai');
  if (!reportEl) return;
  var equipmentId = unit.equipmentId || unit.id || '';
  // repairIntel.woSummaries flag from get/build/fetch-new (refresh-ai keeps it).
  var woSumOn = false;
  if (!window.repairIntel) {
    reportEl.innerHTML = '<div class="dp-empty" style="color:var(--mut)">Repair intelligence unavailable.</div>';
    return;
  }

  function fmtDate(ms) {
    if (!ms) return 'Unknown';
    try { var d = new Date(ms); return (d.getMonth()+1)+'/'+d.getDate()+'/'+String(d.getFullYear()).slice(2); }
    catch (_) { return 'Unknown'; }
  }
  function fmtAgo(ms) {
    if (!ms) return '';
    var days = Math.round((Date.now() - ms) / 86400000);
    if (days <= 0) return 'today';
    if (days === 1) return '1 day ago';
    return days + ' days ago';
  }

  function renderStatus(res) {
    if (!statusEl) return;
    var cp = res && res.checkpoint;
    if (!cp) {
      statusEl.innerHTML = '<span class="dp-ri-status-cold">Not synced yet \u2014 click <b>Build Full History</b> to pull this unit\u2019s repair history from AAP.</span>';
      return;
    }
    var last = cp.last_incr_sync_at || cp.last_full_sync_at;
    var cov = '';
    try { var c = cp.source_coverage ? JSON.parse(cp.source_coverage) : null; if (c && c.relay) cov = ' \u00b7 source: ' + esc(c.relay); } catch (_) {}
    var span = (res.report && res.report.spanDays) ? ' \u00b7 history spans ' + res.report.spanDays + ' days' : '';
    statusEl.innerHTML = '<span class="dp-ri-status-ok">Last synced ' + esc(fmtAgo(last)) + ' (' + esc(fmtDate(last)) + ')' +
      (cp.records_total != null ? ' \u00b7 ' + cp.records_total + ' records' : '') + span + cov + '</span>' +
      (cp.last_error ? '<span class="dp-ri-status-err"> \u00b7 ' + esc(String(cp.last_error).slice(0,120)) + '</span>' : '');
  }

  function renderAi(ai) {
    if (!ai || (!ai.summary && !(ai.recommendations && ai.recommendations.length))) return '';
    var sum = ai.summary
      ? '<div class="dp-ri-ai-summary">' + esc(ai.summary) + '</div>'
      : '';
    var recs = (ai.recommendations || []).map(function(r){
      var pr = (r.priority || 'low');
      return '<div class="dp-ri-rec dp-ri-rec--' + esc(pr) + '">' +
        '<div class="dp-ri-rec-head"><span class="dp-ri-rec-kind">' + esc(r.kind || 'monitor') + '</span>' +
          '<span class="dp-ri-rec-pri">' + esc(pr) + '</span></div>' +
        '<div class="dp-ri-rec-finding">' + esc(r.finding || '') + '</div>' +
        (r.recommendedAction ? '<div class="dp-ri-rec-action"><b>Action:</b> ' + esc(r.recommendedAction) + '</div>' : '') +
        (r.reason ? '<div class="dp-ri-rec-reason">' + esc(r.reason) + '</div>' : '') +
      '</div>';
    }).join('');
    var recBlock = recs
      ? '<div class="dp-ri-sub">Advisory recommendations <span class="dp-ri-sub-note">(advisory only \u2014 never changes readiness)</span></div>' + recs
      : '';
    return '<div class="dp-ri-ai">' +
      '<div class="dp-ri-sub">AI analysis <span class="dp-ri-sub-note">(narrative on top of the deterministic facts)</span></div>' +
      sum + recBlock +
    '</div>';
  }

  function renderReport(rep, ai) {
    if (!rep) { reportEl.innerHTML = '<div class="dp-empty" style="color:var(--mut)">No report.</div>'; return; }
    var aiHtml = renderAi(ai);
    var s = rep.executiveSummary || {};
    var eff = s.effectiveness || {};
    function stat(label, val, cls) {
      return '<div class="dp-ri-stat ' + (cls||'') + '"><div class="dp-ri-stat-val">' + esc(String(val)) + '</div><div class="dp-ri-stat-lbl">' + esc(label) + '</div></div>';
    }
    if (!s.totalRepairEvents) {
      reportEl.innerHTML = aiHtml + '<div class="dp-empty" style="color:var(--mut);font-style:italic">No repair history stored yet. Click <b>Build Full History</b> to pull it from AAP.</div>';
      return;
    }
    var stats = '<div class="dp-ri-stats">' +
      stat('Repair events', s.totalRepairEvents) +
      stat('Corrective', s.correctiveRepairs) +
      stat('PM', s.pmEvents) +
      stat('Repeat-failure groups', s.repeatFailureGroups, s.repeatFailureGroups ? 'dp-ri-stat--warn' : '') +
      stat('Unresolved / repeated', s.unresolvedIssues, s.unresolvedIssues ? 'dp-ri-stat--warn' : '') +
      stat('Known downtime (hrs)', s.totalKnownDowntimeHours != null ? s.totalKnownDowntimeHours : 'Unknown') +
    '</div>';

    var cov = (s.downtimeCoveragePct != null)
      ? '<div class="dp-ri-note">Downtime computed for ' + s.downtimeCoveragePct + '% of events (rest lack timestamps \u2014 shown as Unknown, never estimated).</div>'
      : '';

    var topCats = (s.topCategories || []).map(function(c){ return '<span class="dp-ri-chip">' + esc(c.key) + ' \u00d7' + c.count + '</span>'; }).join('');
    var catsBlock = topCats ? '<div class="dp-ri-sub">Top categories</div><div class="dp-ri-chips">' + topCats + '</div>' : '';

    var effBlock = '<div class="dp-ri-sub">Repair effectiveness <span class="dp-ri-sub-note">(evidence-based; a closed WO is not assumed resolved)</span></div>' +
      '<div class="dp-ri-chips">' +
        '<span class="dp-ri-chip dp-ri-chip--ok">resolved ' + (eff.resolved||0) + '</span>' +
        '<span class="dp-ri-chip dp-ri-chip--warn">resolved-repeated ' + (eff.resolvedRepeated||0) + '</span>' +
        '<span class="dp-ri-chip">partial ' + (eff.partial||0) + '</span>' +
        '<span class="dp-ri-chip dp-ri-chip--bad">unresolved ' + (eff.unresolved||0) + '</span>' +
        '<span class="dp-ri-chip">referred ' + (eff.referred||0) + '</span>' +
        '<span class="dp-ri-chip">cancelled ' + (eff.cancelled||0) + '</span>' +
        '<span class="dp-ri-chip">unknown ' + (eff.unknown||0) + '</span>' +
      '</div>';

    var rf = (rep.repeatFailures || []).map(function(g){
      var wos = (g.workOrders || []).slice(0, 6).map(function(w){
        return '<li>' + esc(fmtDate(w.reportedAt)) + ' \u00b7 ' + esc(w.vendor || 'vendor n/a') + ' \u00b7 ' + esc(w.status || '') + '</li>';
      }).join('');
      return '<div class="dp-ri-rf">' +
        '<div class="dp-ri-rf-head"><span class="dp-ri-rf-comp">' + esc(g.component) + '</span>' +
          '<span class="dp-ri-rf-count">' + g.count + ' events</span></div>' +
        '<ul class="dp-ri-rf-list">' + wos + '</ul>' +
      '</div>';
    }).join('');
    var rfBlock = rf
      ? '<div class="dp-ri-sub">Repeat failures <span class="dp-ri-sub-note">(same component recurring \u2014 pattern to investigate, not proof of defect)</span></div>' + rf
      : '';

    rcaEntries = {};
    var tl = (rep.timeline || []).slice(0, 40).map(function(e){
      // RCA button: completed work orders, completed within the last 9 days.
      var rcaHtml = '';
      if (_rcaEligible(e)) {
        rcaEntries[e.workOrderId] = e;
        rcaHtml = '<button class="dp-rca-btn" data-wo="' + esc(e.workOrderId) + '" title="Fill the AAP Root Cause Analysis form for this work order">RCA</button>';
      }
      // Open button: same inline split view as the Daily Notes button (Relay WO
      // + offsite event side by side), without AI drafts.
      // Right pane = dealer portal when known, else the AAP offsite event.
      var hu = historyOpenUrls(e, unit);
      var openTitle = hu.rightKind === 'dealer'
        ? 'Open this work order (Relay + Dealer portal) in split view'
        : 'Open this work order (Relay + Offsite) in split view';
      var openHtml = (hu.left || hu.right)
        ? '<button class="dp-ri-open-btn dp-launcher" data-hist-left="' + escAttr(hu.left) + '" data-hist-right="' + escAttr(hu.right) + '" title="' + openTitle + '">\ud83d\udccb Open</button>'
        : '';
      rcaHtml = openHtml + rcaHtml;
      return historyTimelineCardHtml(e, { buttonsHtml: rcaHtml, woSummaries: woSumOn });
    }).join('');
    var tlBlock = '<div class="dp-ri-sub">Repair timeline <span class="dp-ri-sub-note">(newest first, up to 40)</span></div>' + (tl || '<div class="dp-empty">None.</div>');

    reportEl.innerHTML = aiHtml + stats + cov + catsBlock + effBlock + rfBlock + tlBlock;
    _wireRcaButtons();
    reportEl.querySelectorAll('.dp-ri-open-btn').forEach(function(btn){
      btn.addEventListener('click', function(ev){
        ev.stopPropagation();
        _openInlineSplit(btn.dataset.histLeft || '', btn.dataset.histRight || '', unit.equipmentId, { noDraft: true });
      });
    });
  }

  // ── RCA buttons on the Repair timeline cards ───────────────────────────────
  var rcaEntries = {};
  // Completed work orders only, completed within the last 9 days.
  function _rcaEligible(e) {
    if (!e || !e.workOrderId || !/^[0-9a-f-]{36}$/i.test(e.workOrderId)) return false;
    if (String(e.status || '').toLowerCase() !== 'completed') return false;
    var done = Number(e.completedAt) || 0;
    return done > 0 && (Date.now() - done) <= RCA_WINDOW_MS;
  }
  function _markRcaDone(btn, at, source) {
    if (!btn) return;
    btn.classList.add('dp-rca-btn--done');
    var when = at ? fmtDate(Date.parse(at)) : '';
    btn.innerHTML = '\u2713 RCA done' + (when && when !== 'Unknown' ? ' <span class="dp-rca-when">' + esc(when) + '</span>' : '');
    btn.title = 'RCA ' + (source === 'aap' ? 'found in AAP' : 'submitted from this app') + (when ? ' on ' + when : '') + ' \u2014 click to view or update';
  }
  function _wireRcaButtons() {
    var btns = reportEl.querySelectorAll('.dp-rca-btn');
    if (!btns.length) return;
    btns.forEach(function(btn){
      btn.addEventListener('click', function(ev){
        ev.stopPropagation();
        var entry = rcaEntries[btn.dataset.wo];
        if (!entry) return;
        openRcaModal({ unit: unit, entry: entry, onDone: function(r){ _markRcaDone(btn, r && r.at, 'app'); } });
      });
    });
    // Came here from an "RCA to do" link → jump straight to that WO's RCA.
    if (_pendingRca && Date.now() < _pendingRca.until && _pendingRca.unit === String(unit.equipmentId)) {
      var target = Array.prototype.find.call(btns, function(b){ return b.dataset.wo === _pendingRca.wo; });
      if (target) {
        _pendingRca = null;
        try { target.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) {}
        target.classList.add('dp-rca-btn--flash');
        setTimeout(function(){ target.classList.remove('dp-rca-btn--flash'); }, 2400);
        setTimeout(function(){ target.click(); }, 450);
      }
    }
    if (!window.rca) return;
    var ids = Object.keys(rcaEntries);
    var apply = function(res){
      var st = (res && res.statuses) || {};
      btns.forEach(function(btn){
        var s = st[btn.dataset.wo];
        if (s && s.done) _markRcaDone(btn, s.at, s.source);
      });
    };
    // Local record first (instant), then ask AAP for RCAs filled in elsewhere.
    window.rca.status(ids, { live: false }).then(apply).catch(function(){});
    window.rca.status(ids, { live: true }).then(apply).catch(function(){});
  }

  function setBusy(busy, msg) {
    [btnBuild, btnFetch, btnAi].forEach(function(b){ if (b) b.disabled = !!busy; });
    if (busy && statusEl) statusEl.innerHTML = '<span class="dp-ri-status-busy">' + esc(msg || 'Working\u2026') + '</span>';
  }

  // ── Per-WO AI 3C summaries (flag repairIntel.woSummaries; off → no calls) ──
  function _mark3cSlots(html, onlyPending) {
    Array.prototype.forEach.call(reportEl.querySelectorAll('[data-wo3c]'), function(el){
      if (onlyPending && el.innerHTML.indexOf('dp-ri-3c--pending') < 0) return;
      el.innerHTML = html;
    });
  }
  function fill3c(force) {
    if (!woSumOn || !window.repairIntel || typeof window.repairIntel.woSummaries !== 'function') return;
    var forId = equipmentId;
    window.repairIntel.woSummaries(equipmentId, force ? { force: true } : {}).then(function(r){
      if (!reportEl.isConnected || forId !== equipmentId) return;
      if (r && r.ok && r.results) apply3cResults(reportEl, r.results);
      else _mark3cSlots(render3cInner(null, 'unavailable'), true);
    }).catch(function(){
      if (reportEl.isConnected) _mark3cSlots(render3cInner(null, 'unavailable'), true);
    });
  }
  // Always ask when on: the main side's content-hash cache makes unchanged WOs
  // free ('cached'), while WOs whose evidence/dealer notes changed since their
  // stored 3C (e.g. after Build / Fetch New hydrated detail) are recomputed.
  function _maybeFill3c(rep) {
    if (!woSumOn) return;
    var tl = (rep && rep.timeline) || [];
    if (tl.length) fill3c(false);
  }

  function load(initial) {
    window.repairIntel.get(equipmentId).then(function(res){
      res = res || {};
      woSumOn = !!res.woSummaries;
      renderStatus(res);
      renderReport(res.report, res.ai);
      _maybeFill3c(res.report);
    }).catch(function(e){
      reportEl.innerHTML = '<div class="dp-empty" style="color:var(--red)">Failed to load report: ' + esc((e && e.message) || 'error') + '</div>';
    });
  }

  function runSync(fn, label) {
    setBusy(true, label);
    fn(equipmentId).then(function(res){
      res = res || {};
      setBusy(false);
      if (res.ok === false && res.error) toast.show('warn', equipmentId + ': ' + res.error, 5000);
      else if (res.sync) {
        var sy = res.sync;
        if ((sy.errors && sy.errors.length)) {
          toast.show('warn', equipmentId + ': ' + sy.errors[0], 5000);
        } else if ((sy.retrieved || 0) === 0) {
          toast.show('info', equipmentId + ': no work orders returned by AAP for this unit.', 5000);
        } else {
          toast.show('info', equipmentId + ' synced: ' + sy.retrieved + ' WOs \u2014 +' + (sy.added||0) + ' new, ' + (sy.updated||0) + ' updated' + (sy.excluded ? ', ' + sy.excluded + ' excluded' : ''), 4000);
        }
      } else {
        toast.show('info', equipmentId + ': sync returned no data.', 4000);
      }
      if ('woSummaries' in res) woSumOn = !!res.woSummaries;
      renderStatus(res);
      renderReport(res.report, res.ai);
      _maybeFill3c(res.report);
    }).catch(function(e){
      setBusy(false);
      toast.show('error', 'Sync failed: ' + ((e && e.message) || 'error'), 4000);
    });
  }

  if (btnBuild) btnBuild.addEventListener('click', function(){ runSync(window.repairIntel.build, 'Building full 12-month history\u2026'); });
  if (btnFetch) btnFetch.addEventListener('click', function(){ runSync(window.repairIntel.fetchNew, 'Fetching new data\u2026'); });
  if (btnAi) btnAi.addEventListener('click', function(){
    setBusy(true, 'Refreshing AI analysis\u2026');
    window.repairIntel.refreshAi(equipmentId).then(function(res){
      setBusy(false);
      res = res || {};
      if (res.pending) toast.show('info', 'AI lane is busy or offline right now \u2014 the deterministic report is still current. Try again shortly.', 4500);
      else if (res.ok === false && res.error) toast.show('warn', res.error, 3500);
      else if (res.ok) toast.show('info', 'AI analysis updated for ' + equipmentId, 3000);
      if (res.report) renderReport(res.report, res.ai);
      else load();
      // Chain the per-WO 3C refresh (forced, normal priority) when enabled.
      if (woSumOn) { _mark3cSlots(render3cInner(null, 'pending'), false); fill3c(true); }
    }).catch(function(e){ setBusy(false); toast.show('error', 'AI refresh failed: ' + ((e && e.message)||'error'), 4000); });
  });

  load(true);
}

// ── _wireHistoryPane ───────────────────────────────────────────────────────
// Populates the History tab's Breakdown History: one card per down->up repair
// cycle (date down -> date back . duration . root cause . vendor) plus an AI
// analysis line each, with a quick AI summary of the unit's pattern at top.
// All computed server-side by the breakdown-history:get IPC (buildBreakdowns +
// cached AI); this just fetches and renders. Honest empty state when none.
export function _wireHistoryPane(unit) {
  var list    = document.getElementById('dp-breakdown-list');
  var summary = document.getElementById('dp-breakdown-summary');
  if (!list) return;

  function fmtDateShort(ymd) {
    if (!ymd) return '';
    var p = String(ymd).split('-');
    if (p.length !== 3) return esc(ymd);
    return parseInt(p[1], 10) + '/' + parseInt(p[2], 10) + '/' + p[0].slice(2);
  }

  function renderCard(b) {
    var back = b.ongoing
      ? '<span class="dp-bd-ongoing">ongoing</span>'
      : '<span class="dp-bd-date">' + fmtDateShort(b.backDate) + '</span>';
    var dur = b.days != null ? b.days + 'd' : (b.ongoing ? 'still down' : '?');
    var vend = b.vendor ? '<span class="dp-bd-vendor">' + esc(b.vendor) + '</span>' : '';
    var analysis = b.analysis
      ? '<div class="dp-bd-analysis"><span class="dp-bd-analysis-label">Analysis:</span> ' + esc(b.analysis) + '</div>'
      : '';
    var tl = _histTimelineOf(b);
    var toggle = tl ? '<button type="button" class="dp-hist-toggle" data-bd-tl="' + escAttr(String(b._idx)) + '" aria-expanded="false">Timeline (' + tl.count + ')</button>' +
      '<div class="dp-bd-timeline" hidden></div>' : '';
    return '<div class="dp-bd-card' + (b.ongoing ? ' dp-bd-card--ongoing' : '') + '">' +
      '<div class="dp-bd-head">' +
        '<span class="dp-bd-dates"><span class="dp-bd-date">' + fmtDateShort(b.downDate) + '</span>' +
          '<span class="dp-bd-arrow"> \u2192 </span>' + back + '</span>' +
        '<span class="dp-bd-dur">' + esc(dur) + '</span>' +
      '</div>' +
      (b.reportedIssue ? '<div class="dp-bd-reported"><span class="dp-bd-field-label">Reported:</span> ' + esc(b.reportedIssue) + '</div>' : '') +
      '<div class="dp-bd-cause"><span class="dp-bd-field-label">Root cause:</span> ' + esc(b.rootCause || 'Repair') + '</div>' +
      (vend ? '<div class="dp-bd-meta">' + vend + '</div>' : '') +
      analysis +
      toggle +
    '</div>';
  }

  // Timeline (N) toggle (design §14): a card matches an rt_episode opened within ±1 day of its
  // downDate (read-only events, newest 5 + Show more); with none, the notesStore timelineArchive entry
  // closed within ±2 days of backDate, shown as "Orcha (archived)" lines. Basic and read-only (D16, MF-12).
  var DAY = 86400000;
  var rtEps = [];
  var archives = [];
  function _ymdMs(ymd) { var p = String(ymd || '').split('-'); return p.length === 3 ? new Date(+p[0], +p[1] - 1, +p[2], 12).getTime() : NaN; }
  function _histTimelineOf(b) {
    var down = _ymdMs(b.downDate);
    if (Number.isFinite(down)) {
      var ep = rtEps.find(function(e) { return Number.isFinite(e.openedAt) && Math.abs(e.openedAt - down) <= 1.5 * DAY && e.count > 0; });
      if (ep) return { kind: 'episode', episodeId: ep.episodeId, count: ep.count };
    }
    var back = _ymdMs(b.backDate);
    if (Number.isFinite(back)) {
      var ar = archives.find(function(a) { var c = new Date(a && a.closedAt).getTime(); return Number.isFinite(c) && Math.abs(c - back) <= 2.5 * DAY && a.timeline; });
      if (ar) { var lines = legacyItemsHtml(ar.timeline).count; if (lines) return { kind: 'archive', timeline: ar.timeline, count: lines }; }
    }
    return null;
  }
  var _bds = [];
  function _histPaint(box, tl, shown) {
    if (tl.kind === 'archive') {
      // Archived text is oldest first; show newest first.
      var lines = String(tl.timeline).split('\n').filter(function(l) { return l.trim().length > 5; }).reverse();
      box.innerHTML = '<div class="dp-rt-list">' + legacyItemsHtml(lines.slice(0, shown).join('\n'), { archived: true }).html + '</div>' +
        (lines.length > shown ? '<button type="button" class="dp-rt-more" data-hist-more="1">Show more (' + (lines.length - shown) + ')</button>' : '');
      box._histShown = Math.min(shown, lines.length);
      return Promise.resolve();
    }
    if (!(window.fleet && typeof window.fleet.rtGet === 'function')) { box.innerHTML = '<div class="dp-empty">Timeline unavailable.</div>'; return Promise.resolve(); }
    var offset = box._histShown || 0;
    var opts = offset ? { episodeId: tl.episodeId, offset: offset, limit: 20 } : { episodeId: tl.episodeId };
    return Promise.resolve(window.fleet.rtGet(unit.equipmentId, opts)).then(function(res) {
      if (!res || res.ok === false || !Array.isArray(res.events)) throw new Error((res && (res.error || res.code)) || 'no data');
      var total = Number.isFinite(res.total) ? res.total : offset + res.events.length;
      var items = eventListHtml(res.events, { readOnly: true });
      var lst = offset ? box.querySelector('.dp-rt-list') : null;
      if (lst) lst.insertAdjacentHTML('beforeend', items);
      else box.innerHTML = '<div class="dp-rt-list">' + items + '</div>';
      box._histShown = offset + res.events.length;
      var oldMore = box.querySelector('[data-hist-more]');
      if (oldMore) oldMore.remove();
      if (total > box._histShown && res.events.length && box._histShown < _RT_DOM_MAX) {
        box.insertAdjacentHTML('beforeend', '<button type="button" class="dp-rt-more" data-hist-more="1">Show more (' + (total - box._histShown) + ')</button>');
      }
    }).catch(function(e) { if (!offset) box.innerHTML = '<div class="dp-empty" style="color:var(--red)">Timeline failed to load: ' + esc((e && e.message) || 'error') + '</div>'; else toast.show('warn', 'Could not load more', 4000); });
  }
  if (!list._rtHistWired) {
    list._rtHistWired = true;
    list.addEventListener('click', function(e) {
      var card = e.target.closest('.dp-bd-card');
      if (!card) return;
      var box = card.querySelector('.dp-bd-timeline');
      var tog = e.target.closest('[data-bd-tl]');
      var b = tog ? _bds[parseInt(tog.getAttribute('data-bd-tl'), 10)] : null;
      if (tog && box && b) {
        var open = box.hidden;
        box.hidden = !open;
        tog.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open && !box._histLoaded) { box._histLoaded = true; box._histTl = _histTimelineOf(b); box.innerHTML = '<div class="dp-empty">Loading\u2026</div>'; _histPaint(box, box._histTl, 5); }
        return;
      }
      if (e.target.closest('[data-hist-more]') && box && box._histTl) {
        var mb = e.target.closest('[data-hist-more]');
        mb.disabled = true;
        _histPaint(box, box._histTl, (box._histShown || 5) + 20);
        return;
      }
      if (e.target.closest('.dp-rt-details-btn')) {
        var it = e.target.closest('.dp-tl3-item');
        if (it) _rtToggleDetails(it, e.target.closest('.dp-rt-details-btn'));
      }
    });
  }

  var fetch = (window.fleet && window.fleet.breakdownHistory)
    ? window.fleet.breakdownHistory(unit.equipmentId, unit).catch(function(e) { return { breakdowns: [], summary: '', error: (e && e.message) || 'error' }; })
    : Promise.resolve({ breakdowns: [], summary: '' });
  var epsP = (window.fleet && typeof window.fleet.rtEpisodes === 'function')
    ? Promise.resolve().then(function() { return window.fleet.rtEpisodes(unit.equipmentId); }).then(function(r) { rtEps = (r && Array.isArray(r.episodes)) ? r.episodes : []; }).catch(function() {})
    : Promise.resolve();
  var archP = (window.notes && typeof window.notes.getUnit === 'function')
    ? Promise.resolve().then(function() { return window.notes.getUnit(unit.equipmentId); }).then(function(n) { archives = (n && Array.isArray(n.timelineArchive)) ? n.timelineArchive : []; }).catch(function() {})
    : Promise.resolve();

  Promise.all([fetch, epsP, archP]).then(function(all) {
    var res = all[0] || {};
    var bds = res.breakdowns || [];
    bds.forEach(function(b, i) { if (b && typeof b === 'object') b._idx = i; });
    _bds = bds;
    if (summary) {
      summary.innerHTML = res.summary
        ? '<div class="dp-bd-summary-text">' + esc(res.summary) + '</div>'
        : '';
    }
    if (!bds.length) {
      list.innerHTML = '<div class="dp-empty" style="color:var(--mut);font-style:italic">No breakdowns in the last 3 months.</div>';
      return;
    }
    list.innerHTML = bds.map(renderCard).join('');
  }).catch(function(e) {
    list.innerHTML = '<div class="dp-empty" style="color:var(--red)">Failed to load breakdown history: ' + esc((e && e.message) || 'error') + '</div>';
  });
}

// ── _wireNotes ────────────────────────────────────────────────────────────────
function _wireNotes(unit) {
  var notesEl = document.getElementById('dp-notes');
  var savedEl = document.getElementById('dp-notes-saved');
  if (!notesEl) return;
  if (window.notes) {
    window.notes.getUnit(unit.equipmentId).then(function(n){ if(n&&n.content) notesEl.value=n.content; }).catch(function(){});
  }
  async function _save() {
    if (!window.notes) return;
    try {
      await window.notes.saveUnit({ unitId: unit.equipmentId, content: notesEl.value });
      if (savedEl) { savedEl.classList.add('visible'); setTimeout(function(){ savedEl.classList.remove('visible'); }, 2000); }
    } catch(e) { console.warn('Notes save failed', e); }
  }
  notesEl.addEventListener('blur', _save);
  var saveBtn = document.getElementById('dp-save-notes');
  if (saveBtn) saveBtn.addEventListener('click', _save);
}


function close() {
  if (_panel) {
    _panel.classList.remove('detail-panel--open');
    setTimeout(() => {
      if (_panel) _panel.innerHTML = '';
      _unit = null;
      _teardownVendorBus();
      _teardownNotesSub();
    }, 300);
  }
  bus.emit('ui:unit-deselect');
}


// Offline quick-add timeline entry
function _injectOfflineQuickAdd(container, equipmentId) {
  if (!container || container.querySelector('.offline-quick-add')) return;
  const div = document.createElement('div');
  div.className = 'offline-quick-add';
  div.style.cssText = 'padding:8px;border-top:1px solid var(--bdr,#30363d);display:flex;gap:6px;align-items:center;';
  const today = new Date();
  const dateStr = String(today.getMonth()+1).padStart(2,'0') + '/' + String(today.getDate()).padStart(2,'0');
  div.innerHTML = '<span style="font-size:10px;color:var(--mut,#484f58);font-family:monospace;">' + dateStr + ' -</span>' +
    '<input class="offline-quick-input" placeholder="Quick note..." style="flex:1;background:var(--el,#21262d);border:1px solid var(--bdr,#30363d);border-radius:4px;padding:4px 8px;color:var(--txt,#e6edf3);font-size:11px;" />' +
    '<button class="offline-quick-btn" style="background:var(--acc,#58a6ff);border:none;border-radius:4px;color:#fff;padding:4px 10px;font-size:11px;cursor:pointer;font-weight:600;">+</button>';
  container.appendChild(div);
  
  const input = div.querySelector('.offline-quick-input');
  const btn = div.querySelector('.offline-quick-btn');
  
  function submit() {
    const text = input.value.trim();
    if (!text) return;
    // Always queue through AI for rewrite (works offline AND online)
    if (window.fleet && window.fleet.queueOffline) {
      window.fleet.queueOffline(equipmentId, text);
    }
    // Also add raw to local display immediately
    const store = window._notesCache || {};
    const u = store[equipmentId] || {};
    u.timeline = u.timeline ? u.timeline + '\n' + dateStr + ' - ' + text : dateStr + ' - ' + text;
    store[equipmentId] = u;
    window._notesCache = store;
    input.value = '';
    // Refresh the timeline display
    const tlEl = container.querySelector('.dp-timeline-entries');
    if (tlEl) {
      const entry = document.createElement('div');
      entry.className = 'dp-tl-entry';
      entry.style.cssText = 'font-size:11px;color:var(--txt2,#8b949e);padding:3px 0;border-left:2px solid var(--acc,#58a6ff);padding-left:8px;margin:2px 0;opacity:0.7;';
      entry.textContent = dateStr + ' - ' + text + ' (pending AI rewrite)';
      tlEl.appendChild(entry);
    }
  }
  
  btn.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
}

// Keep the drawer between #topbar and the bottom status bar: copy their real
// heights into the --topbar-h / --statusbar-h tokens used by .detail-panel
// (the status bar grows when the auth step-up banner is shown).
function _syncDrawerBounds() {
  try {
    const root = document.documentElement;
    const tb = document.getElementById('topbar');
    const sb = document.getElementById('status-bar-mount');
    if (tb) root.style.setProperty('--topbar-h', Math.round(tb.getBoundingClientRect().bottom) + 'px');
    if (sb) root.style.setProperty('--statusbar-h', Math.max(0, Math.round(window.innerHeight - sb.getBoundingClientRect().top)) + 'px');
  } catch (_) { /* keep the CSS defaults */ }
}

export function init(container) {
  _panel = document.createElement('div');
  _panel.id = 'detail-panel';
  _panel.className = 'detail-panel';
  document.body.appendChild(_panel);

  bus.on('ui:unit-select', ({ unit, tab, rcaWorkOrderId }) => {
    // "RCA to do" badge / overview line: once that WO's RCA button renders on
    // the History tab, scroll to it and open its RCA form (see _wireRcaButtons).
    _pendingRca = rcaWorkOrderId ? { wo: String(rcaWorkOrderId), unit: String(unit && unit.equipmentId || ''), until: Date.now() + 30000 } : null;
    _renderUnit(unit);
    _syncDrawerBounds();
    requestAnimationFrame(() => _panel.classList.add('detail-panel--open'));
    // Optional: open on a specific tab (e.g. the overview's "RCA to do" list
    // opens straight on History, where the RCA button is).
    if (tab) {
      requestAnimationFrame(() => {
        const btn = _panel && _panel.querySelector('.dp-tab[data-tab="' + String(tab).replace(/"/g, '') + '"]');
        if (btn) btn.click();
      });
    }

    // LAZY per-unit API refresh (API mode): the bulk fleet load skips comments
    // AND the multi-WO (planned/unplanned) detail for speed. When a unit opens,
    // pull its fresh comment thread + ALL its work orders from the API and
    // re-render. Best-effort; never blocks the panel (already rendered above).
    try {
      if (window.aapApi && window.aapApi.refreshUnit && unit && unit.equipmentId) {
        // Only when the row looks API-sourced or is missing its timeline/WO set.
        const needsDetail = unit._apiSourced || !unit.repairTimeline || !unit._secondaryWRs;
        if (needsDetail) {
          const _targetId = unit.equipmentId;
          window.aapApi.refreshUnit(_targetId).then((res) => {
            if (!res || res.ok === false || !res.row) return;
            // Only patch if the user is still on this same unit.
            if (!_unit || _unit.equipmentId !== _targetId) return;
            if (!_panel || !_panel.classList.contains('detail-panel--open')) return;
            const fresh = res.row;
            // ASSET-IS-TRUTH: if the fresh row reports the unit as in-service
            // (relaySynced:false — the API cleared the WO framing because the
            // asset is Active), ADOPT those cleared values instead of falling
            // back to the stale _unit WO data. Otherwise the "x || _unit.x"
            // fallbacks below would re-show the old work order (124124 showing
            // "Active / Offsite Shop Repair" with a 2-year-old WO).
            const _freshAvailable = fresh.relaySynced === false;
            const patched = _freshAvailable
              ? Object.assign({}, _unit, {
                  relaySynced: false,
                  lifecycleState: fresh.lifecycleState || _unit.lifecycleState,
                  lifecycleReason: '',
                  vendor: '', serviceState: '', subState: '', serviceCategory: '',
                  issueDetails: '', issueSummary: '', workRequestId: '', serviceUrl: '',
                  _serviceId: '', created: '', completed: '', level1: '', level2: '',
                  repairTimeline: '', fullConversation: '',
                  vin: fresh.vin || _unit.vin,
                  pmB: fresh.pmB || _unit.pmB, pmX: fresh.pmX || _unit.pmX,
                  dot: fresh.dot || _unit.dot, quarterlyLift: fresh.quarterlyLift || _unit.quarterlyLift,
                  pmBDue: fresh.pmBDue || _unit.pmBDue, pmXDue: fresh.pmXDue || _unit.pmXDue,
                  dotDue: fresh.dotDue || _unit.dotDue, quarterlyLiftDue: fresh.quarterlyLiftDue || _unit.quarterlyLiftDue,
                  _secondaryWRs: [],
                })
              : Object.assign({}, _unit, {
                  relaySynced:    fresh.relaySynced != null ? fresh.relaySynced : _unit.relaySynced,
                  lifecycleState: fresh.lifecycleState || _unit.lifecycleState,
                  lifecycleReason: fresh.lifecycleReason != null ? fresh.lifecycleReason : _unit.lifecycleReason,
                  vendor:         fresh.vendor || _unit.vendor,
                  serviceState:   fresh.serviceState || _unit.serviceState,
                  subState:       fresh.subState || _unit.subState,
                  serviceCategory: fresh.serviceCategory || _unit.serviceCategory,
                  issueDetails:   fresh.issueDetails || _unit.issueDetails,
                  issueSummary:   fresh.issueSummary || _unit.issueSummary,
                  workRequestId:  fresh.workRequestId || _unit.workRequestId,
                  serviceUrl:     fresh.serviceUrl || _unit.serviceUrl,
                  _serviceId:     fresh._serviceId || _unit._serviceId,
                  created:        fresh.created || _unit.created,
                  completed:      fresh.completed || _unit.completed,
                  level1:         fresh.level1 || _unit.level1,
                  level2:         fresh.level2 || _unit.level2,
                  repairTimeline: fresh.repairTimeline || _unit.repairTimeline,
                  vin:            fresh.vin || _unit.vin,
                  geofence:       fresh.geofence || _unit.geofence,
                  pmB: fresh.pmB || _unit.pmB, pmX: fresh.pmX || _unit.pmX,
                  dot: fresh.dot || _unit.dot, quarterlyLift: fresh.quarterlyLift || _unit.quarterlyLift,
                  pmBDue: fresh.pmBDue || _unit.pmBDue, pmXDue: fresh.pmXDue || _unit.pmXDue,
                  dotDue: fresh.dotDue || _unit.dotDue, quarterlyLiftDue: fresh.quarterlyLiftDue || _unit.quarterlyLiftDue,
                  // Offsite (Decisiv/ASIST) — gives Split View its right pane immediately.
                  offsiteShopEventUrl: fresh.offsiteShopEventUrl || _unit.offsiteShopEventUrl,
                  savedOffsiteUrl:     fresh.savedOffsiteUrl || _unit.savedOffsiteUrl,
                  offsiteShopEvent:    fresh.offsiteShopEvent || _unit.offsiteShopEvent,
                  asistSrUrl:          fresh.asistSrUrl || _unit.asistSrUrl,
                  asistLabel:          fresh.asistLabel || _unit.asistLabel,
                  asistSource:         fresh.asistSource || _unit.asistSource,
                  // Case stage moves forward (Repair -> Ready): fresh wins.
                  offsiteStage:        fresh.offsiteStage || _unit.offsiteStage,
                  offsiteStageDetail:  fresh.offsiteStageDetail || _unit.offsiteStageDetail,
                  offsiteStageSince:   fresh.offsiteStageSince || _unit.offsiteStageSince,
                }, refreshPatchWRs(_unit, fresh));
            // Preserve the active tab across the re-render.
            const activeEl = _panel.querySelector('.dp-tab.active');
            const activeTab = activeEl && activeEl.dataset ? activeEl.dataset.tab : null;
            _renderUnit(patched);
            if (activeTab) {
              const btn = _panel.querySelector('.dp-tab[data-tab="' + activeTab + '"]');
              const pane = document.getElementById('dp-pane-' + activeTab);
              if (btn && pane) {
                _panel.querySelectorAll('.dp-tab').forEach((t) => t.classList.remove('active'));
                _panel.querySelectorAll('.dp-pane').forEach((p) => p.classList.remove('active'));
                btn.classList.add('active');
                pane.classList.add('active');
              }
              _emitTabContext();
            }
          }).catch(() => { /* best-effort */ });
        }
      }
    } catch (_) { /* best-effort; panel already rendered */ }
  });

  bus.on('ui:unit-deselect', () => {
    if (_panel) _panel.classList.remove('detail-panel--open');
    _teardownNotesSub();   // reopening always re-renders and re-subscribes
  });

  // Live WR refresh: the detail panel renders ONCE from the unit object captured
  // at ui:unit-select time. If the panel is opened BEFORE Relay resolves that
  // unit's work-request data (common — the panel opens instantly, Relay finishes
  // seconds/minutes later), the WR card renders "No Relay WR data" and used to
  // stay stuck there forever, because only the timeline live-refreshed
  // (onNotesUpdated) — the WR card never did. Fix: when fresh fleet:data arrives,
  // if THIS unit's row now has WR data it didn't before, re-render the panel
  // (preserving the active tab so the user isn't yanked off their current view).
  bus.on('fleet:data', (data) => {
    if (!_panel || !_unit) return;
    if (!_panel.classList.contains('detail-panel--open')) return;
    const rows = (data && data.rows) || [];
    const fresh = rows.find(r => r.equipmentId === _unit.equipmentId);
    if (!fresh) return;

    // Did WR data materially change? (empty -> populated, or vendor/state/UUID changed)
    const wrKey = (u) => [
      u.relaySynced ? 1 : 0, u.vendor || '', u.serviceState || '',
      u.issueDetails || '', u._serviceUUID || '', u.offsiteShopEventUrl || '',
      u.repairTimeline || '',
    ].join('|');
    if (wrKey(fresh) === wrKey(_unit)) return; // nothing relevant changed — leave the panel alone

    // Preserve which tab the user is on so a background refresh doesn't reset it.
    const activeTab = (_panel.querySelector('.dp-tab.active') || {}).dataset
      ? _panel.querySelector('.dp-tab.active').dataset.tab
      : null;

    _renderUnit(fresh);

    if (activeTab) {
      const btn = _panel.querySelector('.dp-tab[data-tab="' + activeTab + '"]');
      const pane = document.getElementById('dp-pane-' + activeTab);
      if (btn && pane) {
        _panel.querySelectorAll('.dp-tab').forEach(t => t.classList.remove('active'));
        _panel.querySelectorAll('.dp-pane').forEach(p => p.classList.remove('active'));
        btn.classList.add('active');
        pane.classList.add('active');
      }
      _emitTabContext();
    }
  });
}


// S23-12: Race-guarded handler for context-menu Dealer WO shortcut
let _pendingDealerWO = null; // { unit, attempts } | null

function _tryDealerWO(unit, attempts) {
  // Guard 1: stale request — user has switched to a different unit
  if (!_unit || (_unit.equipmentId !== unit.equipmentId && _unit.id !== unit.equipmentId)) {
    _pendingDealerWO = null;
    return;
  }
  // Guard 2: panel DOM not yet painted (sec created by _renderUnit sync, so this is very rare)
  const sec = document.getElementById('dp-vendor-section');
  if (!sec) {
    if (attempts >= 12) { _pendingDealerWO = null; return; } // give up after ~200ms
    _pendingDealerWO = { unit, attempts: attempts + 1 };
    requestAnimationFrame(() => {
      if (_pendingDealerWO) _tryDealerWO(_pendingDealerWO.unit, _pendingDealerWO.attempts);
    });
    return;
  }
  // Guard 3: already investigating this unit — don't re-trigger
  if (sec.dataset.investigating === unit.equipmentId) {
    _pendingDealerWO = null;
    sec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }
  _pendingDealerWO = null;
  sec.dataset.investigating = unit.equipmentId;
  _wireVendorPanel(unit);
  sec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

bus.on('ui:dealer-wo-request', ({ unit }) => {
  _pendingDealerWO = { unit, attempts: 0 };
  // Use rAF so ui:unit-select's _renderUnit (synchronous) always runs first
  requestAnimationFrame(() => {
    if (_pendingDealerWO) _tryDealerWO(_pendingDealerWO.unit, _pendingDealerWO.attempts);
  });
});
