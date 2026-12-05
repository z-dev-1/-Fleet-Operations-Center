/**
 * schedulers.js — Scheduler status + control view (Task #8 rebuild)
 *
 * AUTHORITATIVE from the backend ledger. Everything shown here comes from
 * window.fleetScheduler.getState() (structured values only). There is NO
 * localStorage run history and NO parsing of human-readable status strings —
 * the previous version derived status by regex-matching fleet:status messages,
 * which was fragile and could show "sent" when nothing was verified.
 *
 * Sources:
 *   window.fleetScheduler.getState()            - full structured state
 *   window.fleetScheduler.runSpNow()            - manual verified SP push
 *   window.fleetScheduler.runEmailTestNow()     - run next email slot as TEST
 *   window.fleetScheduler.retry/cancel/reconcile/resolveUncertain(jobId)
 *   window.fleetScheduler.setEnabled/setFreshness(patch)
 *   window.fleetScheduler.authenticateOwa() / openSentItems()
 *   window.fleetScheduler.onJobUpdate(cb)       - live state pushes
 *   window.settings.saveScheduleSlots(s)   - save + hot-reload backend slots
 */

import bus      from '../bus.js';
import state    from '../state.js';
import { settings as settingsBridge, sp as spBridge, slack as slackBridge } from '../bridge.js';

let _el        = null;
let _tickTimer = null;
let _state     = null;   // last getState() snapshot
let _busy      = false;

// ── Helpers ───────────────────────────────────────────────────────────────
const _safe = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function _q(id) { return _el ? _el.querySelector('#' + id) : null; }
function _fmtDT(d) {
  if (!d) return '\u2014';
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return '\u2014';
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' +
    dt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
}
function _ageStr(min) {
  if (min == null) return '\u2014';
  if (min < 60) return min + 'm ago';
  return Math.floor(min / 60) + 'h ' + (min % 60) + 'm ago';
}
function _isWd() { const d = new Date().getDay(); return d >= 1 && d <= 5; }

// Structured state -> badge class (NO string parsing).
const _STATE_BADGE = {
  completed: 'ok', sent: 'ok',
  failed: 'err', 'partial-failure': 'err',
  'blocked-auth': 'auth', 'blocked-stale-data': 'stale',
  'delivery-uncertain': 'warn', 'verification-pending': 'warn',
  retry: 'run', running: 'run', syncing: 'run', validating: 'run', verifying: 'run', queued: 'run',
  cancelled: 'skip',
};
function _badge(stateVal) {
  const c = _STATE_BADGE[stateVal] || 'idle';
  return '<span class="sched-badge sched-badge--' + c + '">' + _safe((stateVal || 'idle').toUpperCase()) + '</span>';
}

// ── HTML ──────────────────────────────────────────────────────────────────
function _viewHtml() {
  return '<div class="sched-view" id="sched-view">'
    + '<div class="sched-header">'
    + '<div class="sched-header__left"><div class="sched-title"><span>\u23f1</span> Schedulers</div>'
    + '<div class="sched-subtitle" id="sched-weekday-badge">\u2014</div></div>'
    + '<div class="sched-header__right"><div class="sched-clock" id="sched-clock">\u2014</div>'
    + '<span class="sched-tz" id="sched-tz"></span>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-cb-btn" title="Daily carrier briefing">\ud83d\udcc5 Briefing</button>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-settings-btn" title="Scheduler settings">\u2699</button>'
    + '<button class="sched-btn sched-btn--back" id="sched-back">\u2190 Fleet</button></div>'
    + '</div>'

    // Scheduler settings overlay (gear) — global config knobs: sync interval +
    // data-freshness policy. The per-card times/toggles stay on the cards.
    + '<div class="sched-settings-overlay" id="sched-settings-overlay" style="display:none">'
    + '<div class="sched-settings-panel">'
    + '<div class="sched-settings-head"><span class="sched-settings-title">\u2699 Scheduler Settings</span>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-settings-close">\u2715</button></div>'
    + '<div class="sched-settings-body">'

    + '<div class="sched-settings-group"><div class="sched-settings-group__title">Fleet Sync</div>'
    + '<label class="sched-settings-field"><span>Sync interval (minutes)</span>'
    + '<input class="sched-settings-input" type="number" min="1" max="360" id="sched-set-interval" /></label>'
    + '<div class="sched-settings-hint" id="sched-set-interval-hint"></div></div>'

    + '<div class="sched-settings-group"><div class="sched-settings-group__title">Data Freshness Policy</div>'
    + '<div class="sched-settings-hint">A scheduled push/email is blocked if the fleet data is older than this, to avoid sending stale numbers.</div>'
    + '<label class="sched-settings-field"><span>SharePoint — max data age (min)</span>'
    + '<input class="sched-settings-input" type="number" min="1" max="1440" id="sched-set-sp-age" /></label>'
    + '<label class="sched-settings-field"><span>SharePoint — min rows</span>'
    + '<input class="sched-settings-input" type="number" min="0" max="9999" id="sched-set-sp-rows" /></label>'
    + '<label class="sched-settings-field"><span>Email — max data age (min)</span>'
    + '<input class="sched-settings-input" type="number" min="1" max="1440" id="sched-set-em-age" /></label>'
    + '<label class="sched-settings-field"><span>Email — min rows</span>'
    + '<input class="sched-settings-input" type="number" min="0" max="9999" id="sched-set-em-rows" /></label></div>'

    + '<div class="sched-settings-actions"><button class="sched-btn sched-btn--save" id="sched-settings-save">\u2713 Save settings</button>'
    + '<span class="sched-settings-status" id="sched-settings-status"></span></div>'
    + '</div></div></div>'

    + '<div class="sched-next-banner">'
    + '<span class="sched-next-banner__label">Fleet data:</span>'
    + '<span class="sched-next-banner__slot" id="sched-data-info">\u2014</span>'
    + '<span class="sched-next-banner__in">\u00b7 sources:</span>'
    + '<span class="sched-next-banner__countdown" id="sched-sources">\u2014</span></div>'

    + '<div class="sched-grid">'

    // SP card
    + '<div class="sched-card" id="sched-card-sp">'
    + '<div class="sched-card__head"><div class="sched-card__icon sched-card__icon--sp">\ud83d\udce4</div>'
    + '<div><div class="sched-card__title">SharePoint Push</div><div class="sched-card__sub" id="sched-sp-sub">Weekdays \u2014</div></div>'
    + '<label class="sched-toggle" title="Enable/disable scheduled SP push"><input type="checkbox" id="sched-sp-enabled" /><span>On</span></label>'
    + '<button class="sched-btn sched-btn--ghost sched-card__gear" id="sched-sp-wb-btn" title="SharePoint workbooks">\u2699</button>'
    + '<div class="sched-card__badge" id="sched-sp-badge">\u2014</div></div>'
    + '<div class="sched-card__meta">'
    + '<div class="sched-card__meta-item"><span class="sched-card__meta-label">Last verified</span><span class="sched-card__meta-val" id="sched-sp-last">\u2014</span></div>'
    + '<div class="sched-card__meta-item"><span class="sched-card__meta-label">Next</span><span class="sched-card__meta-val" id="sched-sp-next">\u2014</span></div>'
    + '<div class="sched-card__meta-item"><span class="sched-card__meta-label">Last failure</span><span class="sched-card__meta-val" id="sched-sp-fail">\u2014</span></div>'
    + '</div>'
    + '<div class="sched-card__progress" id="sched-sp-progress" style="display:none">'
    + '<div class="sched-progress-bar" id="sched-sp-bar"></div>'
    + '<div class="sched-progress-msg" id="sched-sp-msg">\u2014</div></div>'
    + '<div class="sched-time-editor">'
    + '<span class="sched-time-editor__label">AM</span><input class="sched-time-input" type="time" id="sched-sp-am" />'
    + '<span class="sched-time-editor__label">PM</span><input class="sched-time-input" type="time" id="sched-sp-pm" />'
    + '<button class="sched-btn sched-btn--save" id="sched-sp-save">\u2713 Save</button></div>'
    + '<div class="sched-card__actions">'
    + '<button class="sched-btn sched-btn--primary" id="sched-sp-trigger">\ud83d\udce4 Run SP Push Now</button>'
    + '</div></div>'

    // Email card
    + '<div class="sched-card" id="sched-card-email">'
    + '<div class="sched-card__head"><div class="sched-card__icon sched-card__icon--email">\ud83d\udce7</div>'
    + '<div><div class="sched-card__title">Auto Email</div><div class="sched-card__sub" id="sched-em-sub">Weekdays \u2014</div></div>'
    + '<label class="sched-toggle" title="Enable/disable scheduled email"><input type="checkbox" id="sched-em-enabled" /><span>On</span></label>'
    + '<button class="sched-btn sched-btn--ghost sched-card__gear" id="sched-em-note-btn" title="Auto-email note">\u2699</button>'
    + '<div class="sched-card__badge" id="sched-em-badge">\u2014</div></div>'
    + '<div class="sched-card__note-banner" id="sched-em-note-banner" style="display:none"></div>'
    + '<div class="sched-card__meta">'
    + '<div class="sched-card__meta-item"><span class="sched-card__meta-label">Last verified</span><span class="sched-card__meta-val" id="sched-em-last">\u2014</span></div>'
    + '<div class="sched-card__meta-item"><span class="sched-card__meta-label">Next</span><span class="sched-card__meta-val" id="sched-em-next">\u2014</span></div>'
    + '<div class="sched-card__meta-item"><span class="sched-card__meta-label">Last failure</span><span class="sched-card__meta-val" id="sched-em-fail">\u2014</span></div>'
    + '</div>'
    + '<div class="sched-time-editor">'
    + '<span class="sched-time-editor__label">AM</span><input class="sched-time-input" type="time" id="sched-em-am" />'
    + '<span class="sched-time-editor__label">PM</span><input class="sched-time-input" type="time" id="sched-em-pm" />'
    + '<button class="sched-btn sched-btn--save" id="sched-em-save">\u2713 Save</button></div>'
    + '<div class="sched-card__actions">'
    + '<button class="sched-btn sched-btn--primary" id="sched-em-test">\ud83e\uddea Run Next Slot as Test</button>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-owa-auth">\ud83d\udd10 Authenticate OWA</button>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-owa-sent">\ud83d\udce4 Sent Items</button>'
    + '</div></div>'

    // Auto-Email Note overlay (gear on the Email card). Optional red-banner
    // text injected at the top of every scheduled auto-send until cleared.
    + '<div class="sched-settings-overlay" id="sched-note-overlay" style="display:none">'
    + '<div class="sched-settings-panel">'
    + '<div class="sched-settings-head"><span class="sched-settings-title">\ud83d\udce7 Auto-Email Note</span>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-note-close">\u2715</button></div>'
    + '<div class="sched-settings-body">'
    + '<div class="sched-settings-hint">Optional note included as a red banner at the top of every scheduled auto-send (AM / PM) until cleared.</div>'
    + '<textarea class="sched-settings-input sched-note-textarea" id="sched-note-text" rows="3" placeholder="e.g. Units at EWR45 excluded due to site freeze"></textarea>'
    + '<label class="sched-settings-field sched-note-oneshot"><span>Clear automatically after next auto-send</span>'
    + '<input type="checkbox" id="sched-note-oneshot" /></label>'
    + '<div class="sched-note-preview" id="sched-note-preview" style="display:none">NOTE: </div>'
    + '<div class="sched-settings-actions"><button class="sched-btn sched-btn--save" id="sched-note-save">\u2713 Save note</button>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-note-clear">Clear note</button>'
    + '<span class="sched-settings-status" id="sched-note-status"></span></div>'
    + '</div></div></div>'

    // SharePoint Workbooks overlay (gear on the SP Push card). Paste an Excel
    // URL -> Load sheets -> pick sheet + operator -> Save. Push targets these.
    + '<div class="sched-settings-overlay" id="sched-wb-overlay" style="display:none">'
    + '<div class="sched-settings-panel sched-settings-panel--wide">'
    + '<div class="sched-settings-head"><span class="sched-settings-title">\ud83d\udcc4 SharePoint Workbooks</span>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-wb-close">\u2715</button></div>'
    + '<div class="sched-settings-body">'
    + '<div class="sched-settings-group__title">Push transport</div>'
    + '<div class="sched-settings-actions"><select class="sched-settings-input" id="sched-sp-transport">'
    + '<option value="auto">Auto (recommended)</option><option value="grasp">GRASP only</option><option value="browser">Browser only</option></select>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-sp-transport-recheck">Recheck</button>'
    + '<button class="sched-btn sched-btn--save" id="sched-sp-grasp-approve" style="display:none">Approve GRASP writes</button></div>'
    + '<div class="sched-settings-hint" id="sched-sp-transport-text"></div>'
    + '<div class="sched-settings-hint" id="sched-sp-backup-note"></div>'
    + '<div class="sched-settings-hint">Paste a SharePoint Excel URL \u2192 Load sheets \u2192 pick sheet + operator \u2192 Save. The app pushes fleet data to these workbooks.</div>'
    + '<label class="sched-settings-field sched-wb-field"><span>SharePoint Excel URL</span></label>'
    + '<input class="sched-settings-input sched-wb-input" id="sched-wb-url" placeholder="Paste SharePoint Excel file URL here\u2026" />'
    + '<div class="sched-settings-actions"><button class="sched-btn sched-btn--save" id="sched-wb-discover">Load sheets</button>'
    + '<span class="sched-settings-status" id="sched-wb-status"></span></div>'
    + '<div id="sched-wb-results" style="display:none"><div class="sched-settings-group__title">Sheets found</div>'
    + '<div id="sched-wb-sheets-list"></div></div>'
    + '<div id="sched-wb-saved" class="sched-wb-saved"></div>'
    + '</div></div></div>'

    // Daily Carrier Briefing overlay (header button). Once a day posts an
    // AI-written fleet snapshot + safety tip to each operator's carrier channel.
    + '<div class="sched-settings-overlay" id="sched-cb-overlay" style="display:none">'
    + '<div class="sched-settings-panel">'
    + '<div class="sched-settings-head"><span class="sched-settings-title">\ud83d\udcc5 Daily Carrier Briefing</span>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-cb-close">\u2715</button></div>'
    + '<div class="sched-settings-body">'
    + '<div class="sched-settings-hint">Posts an AI-written fleet snapshot + safety tip to each operator\u2019s carrier channel (from Operator Channels), tagging the owner. Written from real fleet data \u2014 nothing invented. One message per operator per day.</div>'
    + '<label class="sched-settings-field"><span>Enable daily briefing</span><input type="checkbox" id="sched-cb-enabled" /></label>'
    + '<label class="sched-settings-field"><span>Send time</span><input class="sched-settings-input" type="time" id="sched-cb-send-time" /></label>'
    + '<label class="sched-settings-field"><span>Timezone (IANA)</span><input class="sched-settings-input sched-cb-tz" type="text" id="sched-cb-timezone" placeholder="America/New_York" /></label>'

    + '<div class="sched-settings-group"><div class="sched-settings-group__title">Include in snapshot</div>'
    + '<label class="sched-settings-field"><span>Units down</span><input type="checkbox" id="sched-cb-inc-down" /></label>'
    + '<label class="sched-settings-field"><span>Flagged this week</span><input type="checkbox" id="sched-cb-inc-flagged" /></label>'
    + '<label class="sched-settings-field"><span>Active count</span><input type="checkbox" id="sched-cb-inc-active" /></label>'
    + '<label class="sched-settings-field"><span>Domiciles</span><input type="checkbox" id="sched-cb-inc-domiciles" /></label>'
    + '<label class="sched-settings-field"><span>Flagged threshold (risk \u2265)</span><input class="sched-settings-input" type="number" min="0" max="100" step="1" id="sched-cb-risk-threshold" /></label>'
    + '<label class="sched-settings-field"><span>Include AI safety tip</span><input type="checkbox" id="sched-cb-tip-enabled" /></label></div>'

    + '<label class="sched-settings-field"><span>Test operator</span>'
    + '<select class="sched-settings-input" id="sched-cb-test-operator"><option value="">Auto (first mapped)</option></select></label>'
    + '<div class="sched-settings-hint" id="sched-cb-run-info"></div>'
    + '<div class="sched-settings-actions"><button class="sched-btn sched-btn--save" id="sched-cb-save">\u2713 Save</button>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-cb-test-btn">\ud83e\uddea Test to me</button>'
    + '<button class="sched-btn sched-btn--ghost" id="sched-cb-runnow-btn">Run now (live)</button>'
    + '<span class="sched-settings-status" id="sched-cb-status"></span></div>'
    + '</div></div></div>'

    // DBR DATA card — single daily slot builds 📊 DBR — Fleet Health from fleet
    // data and AI-drafts its rows; retries until today's fleet sync lands.
    + '<div class="sched-card" id="sched-card-dbr">'
    + '<div class="sched-card__head"><div class="sched-card__icon sched-card__icon--sp">\ud83d\udcca</div>'
    + '<div><div class="sched-card__title">DBR DATA Pull</div><div class="sched-card__sub" id="sched-dbr-sub">Weekdays \u2014</div></div>'
    + '<label class="sched-toggle" title="Enable/disable scheduled DBR pull"><input type="checkbox" id="sched-dbr-enabled" /><span>On</span></label>'
    + '<div class="sched-card__badge" id="sched-dbr-badge">\u2014</div></div>'
    + '<div class="sched-card__meta">'
    + '<div class="sched-card__meta-item"><span class="sched-card__meta-label">Last pull</span><span class="sched-card__meta-val" id="sched-dbr-afp-last">\u2014</span></div>'
    + '<div class="sched-card__meta-item"><span class="sched-card__meta-label">Next</span><span class="sched-card__meta-val" id="sched-dbr-next">\u2014</span></div>'
    + '</div>'
    + '<div class="sched-time-editor">'
    + '<span class="sched-time-editor__label">Run at</span><input class="sched-time-input" type="time" id="sched-dbr-time" />'
    + '<button class="sched-btn sched-btn--save" id="sched-dbr-save">\u2713 Save</button></div>'
    + '<div class="sched-card__sub" style="font-size:9px;padding:0 2px">Builds \ud83d\udcca DBR \u2014 Fleet Health (from fleet data) and AI-drafts rows with units down. Waits for today\'s fleet sync and retries until it lands.</div>'
    + '<div class="sched-card__actions">'
    + '<button class="sched-btn sched-btn--primary" id="sched-dbr-trigger">\ud83d\udcca Pull DBR Now (Fleet Health)</button>'
    + '</div></div>'

    + '</div>'   // /sched-grid

    // Attention (blockers / uncertain) surfaced prominently
    + '<div class="sched-section" id="sched-attention-sec" style="display:none">'
    + '<div class="sched-section__title">Needs Attention</div>'
    + '<div id="sched-attention"></div></div>'

    + '<div class="sched-section"><div class="sched-section__title">Today\'s Jobs (from ledger)</div>'
    + '<div class="sched-jobs" id="sched-jobs"></div></div>'

    + '<div class="sched-section"><div class="sched-section__head">'
    + '<div class="sched-section__title">Audit History</div></div>'
    + '<div class="sched-log" id="sched-log"></div></div>'

    + '</div>';
}

// ── CSS (extends the prior shell) ───────────────────────────────────────────
const _CSS = [
  '.view--schedulers{flex:1;overflow-y:auto;padding:16px 20px 32px;display:flex;flex-direction:column;gap:14px}',
  '.sched-view{display:flex;flex-direction:column;gap:14px;max-width:900px;width:100%}',
  '.sched-header{display:flex;align-items:center;justify-content:space-between;gap:12px}',
  '.sched-header__left,.sched-header__right{display:flex;align-items:center;gap:12px}',
  '.sched-title{font-size:15px;font-weight:700;color:var(--txt);display:flex;align-items:center;gap:7px}',
  '.sched-subtitle{font-family:var(--mono);font-size:10px;letter-spacing:1px;text-transform:uppercase;padding:3px 9px;border-radius:5px;font-weight:700}',
  '.sched-subtitle.weekday{color:var(--grn);background:var(--grnd);border:1px solid rgba(126,231,135,.2)}',
  '.sched-subtitle.weekend{color:var(--mut);background:var(--el);border:1px solid var(--bdr)}',
  '.sched-clock{font-family:var(--mono);font-size:13px;color:var(--txt2)}',
  '.sched-tz{font-family:var(--mono);font-size:9px;color:var(--mut)}',
  '.sched-next-banner{display:flex;align-items:center;gap:8px;padding:8px 14px;background:var(--adim);border:1px solid rgba(88,166,255,.2);border-radius:8px;font-size:11px;flex-wrap:wrap}',
  '.sched-next-banner__label{color:var(--txt2)}.sched-next-banner__slot{font-family:var(--mono);font-weight:700;color:var(--acc2)}',
  '.sched-next-banner__in{color:var(--txt2)}.sched-next-banner__countdown{font-family:var(--mono);font-weight:700;font-size:11px;color:var(--acc)}',
  '.sched-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}',
  '.sched-card{background:var(--card);border:1px solid var(--bdr);border-radius:var(--r);padding:16px;display:flex;flex-direction:column;gap:12px;transition:border-color .2s}',
  '.sched-card:hover{border-color:var(--bdrs)}.sched-card.running{border-color:var(--acc);box-shadow:0 0 0 2px rgba(88,166,255,.12)}',
  '.sched-card__head{display:flex;align-items:center;gap:10px}',
  '.sched-card__icon{width:34px;height:34px;border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:16px;flex-shrink:0}',
  '.sched-card__icon--sp{background:var(--adim)}.sched-card__icon--email{background:rgba(126,231,135,.12)}',
  '.sched-card__title{font-size:13px;font-weight:700;color:var(--txt)}.sched-card__sub{font-size:10px;color:var(--txt2);margin-top:2px;font-family:var(--mono)}',
  '.sched-toggle{display:flex;align-items:center;gap:4px;font-size:9px;color:var(--txt2);cursor:pointer;margin-left:auto}',
  '.sched-card__badge{}',
  '.sched-card__meta{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px}',
  '.sched-card__meta-item{display:flex;flex-direction:column;gap:2px}',
  '.sched-card__meta-label{font-size:9px;color:var(--mut);text-transform:uppercase;letter-spacing:.5px}',
  '.sched-card__meta-val{font-family:var(--mono);font-size:11px;color:var(--txt2);font-weight:600}',
  '.sched-card__progress{display:flex;flex-direction:column;gap:5px}',
  '.sched-progress-bar{height:3px;background:var(--acc);border-radius:2px;width:0%;transition:width .4s ease;animation:sched-pulse 1.5s ease-in-out infinite}',
  '@keyframes sched-pulse{0%,100%{opacity:1}50%{opacity:.5}}',
  '.sched-progress-msg{font-size:10px;color:var(--acc2);font-family:var(--mono)}',
  '.sched-card__actions{display:flex;gap:8px;flex-wrap:wrap}',
  '.sched-btn{padding:7px 13px;border-radius:7px;font-size:11px;font-weight:600;border:1px solid var(--bdr);background:var(--el);color:var(--txt);cursor:pointer;transition:all .2s;display:flex;align-items:center;gap:5px}',
  '.sched-btn:hover{border-color:var(--acc);background:var(--adim)}',
  '.sched-btn--primary{background:var(--adim);border-color:var(--acc);color:var(--acc2)}.sched-btn--primary:hover{background:rgba(88,166,255,.2)}',
  '.sched-btn--primary:disabled{opacity:.45;cursor:not-allowed}',
  '.sched-btn--ghost{background:transparent;color:var(--txt2)}.sched-btn--ghost:hover{color:var(--txt);background:var(--el)}',
  '.sched-btn--back{font-size:10px;padding:5px 10px}.sched-btn--sm{font-size:9px;padding:3px 8px}',
  '.sched-badge{font-family:var(--mono);font-size:8px;font-weight:700;letter-spacing:.8px;text-transform:uppercase;padding:2px 7px;border-radius:4px;white-space:nowrap}',
  '.sched-badge--ok{background:var(--grnd);color:var(--grn);border:1px solid rgba(126,231,135,.25)}',
  '.sched-badge--err{background:var(--redd);color:var(--red);border:1px solid rgba(255,123,114,.25)}',
  '.sched-badge--run{background:var(--adim);color:var(--acc2);border:1px solid rgba(88,166,255,.3)}',
  '.sched-badge--warn{background:rgba(255,193,7,.12);color:#d9a406;border:1px solid rgba(255,193,7,.3)}',
  '.sched-badge--auth{background:rgba(255,123,114,.12);color:var(--red);border:1px solid rgba(255,123,114,.3)}',
  '.sched-badge--stale{background:rgba(255,193,7,.12);color:#d9a406;border:1px solid rgba(255,193,7,.3)}',
  '.sched-badge--skip,.sched-badge--idle{background:var(--el);border:1px solid var(--bdr)}',
  '.sched-badge--skip{color:var(--mut)}.sched-badge--idle{color:var(--txt2)}',
  '.sched-section{display:flex;flex-direction:column;gap:8px}',
  '.sched-section__head{display:flex;align-items:center;justify-content:space-between}',
  '.sched-section__title{font-family:var(--mono);font-size:9px;letter-spacing:1.5px;text-transform:uppercase;color:var(--mut);font-weight:700;display:flex;align-items:center;gap:8px}',
  '.sched-section__title::before{content:"";width:10px;height:1px;background:var(--acc)}',
  '.sched-jobs{display:flex;flex-direction:column;gap:5px}',
  '.sched-job{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:8px;border:1px solid var(--bdr);background:var(--card);font-size:11px}',
  '.sched-job__ch{font-size:13px}',
  '.sched-job__scope{font-family:var(--mono);font-size:11px;color:var(--txt);font-weight:600}',
  '.sched-job__meta{font-size:9px;color:var(--mut);font-family:var(--mono)}',
  '.sched-job__recips{font-size:9px;color:var(--txt2)}',
  '.sched-job__spacer{flex:1}',
  '.sched-job__actions{display:flex;gap:5px}',
  '.sched-attn{padding:10px 12px;border-radius:8px;border:1px solid rgba(255,193,7,.3);background:rgba(255,193,7,.08);font-size:11px;color:var(--txt);margin-bottom:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
  '.sched-attn__actions{display:flex;gap:5px;margin-left:auto}',
  '.sched-log{background:var(--card);border:1px solid var(--bdr);border-radius:var(--r);overflow:hidden;max-height:280px;overflow-y:auto}',
  '.sched-log-empty{padding:18px;text-align:center;font-size:11px;color:var(--mut)}',
  '.sched-log-row{display:flex;align-items:flex-start;gap:10px;padding:8px 14px;border-bottom:1px solid rgba(48,54,61,.5);font-size:11px}',
  '.sched-log-row:last-child{border-bottom:none}.sched-log-row:hover{background:var(--hov)}',
  '.sched-log-ts{font-family:var(--mono);font-size:9px;color:var(--mut);white-space:nowrap;width:90px}',
  '.sched-log-msg{color:var(--txt2);line-height:1.4;flex:1}',
  '.sched-time-editor{display:flex;align-items:center;gap:8px;padding:8px 10px;background:var(--el);border-radius:7px;flex-wrap:wrap}',
  '.sched-time-editor__label{font-size:9px;color:var(--mut);text-transform:uppercase;letter-spacing:.5px;font-weight:700}',
  '.sched-time-input{font-family:var(--mono);font-size:12px;font-weight:600;color:var(--txt);background:var(--card);border:1px solid var(--bdr);border-radius:5px;padding:4px 8px;width:90px}',
  '.sched-time-input:focus{outline:none;border-color:var(--acc)}',
  '.sched-btn--save{background:var(--adim);border-color:var(--acc);color:var(--acc2);margin-left:auto}',
  // Scheduler settings gear overlay
  '.sched-settings-overlay{position:fixed;inset:0;z-index:9000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:24px}',
  '.sched-settings-panel{width:min(460px,94vw);max-height:88vh;overflow-y:auto;background:var(--card);border:1px solid var(--bdr);border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.5);display:flex;flex-direction:column}',
  '.sched-settings-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 16px;border-bottom:1px solid var(--bdr);position:sticky;top:0;background:var(--card);z-index:1}',
  '.sched-settings-title{font-size:14px;font-weight:800;color:var(--txt);letter-spacing:.3px}',
  '.sched-settings-body{padding:14px 16px 16px;display:flex;flex-direction:column;gap:16px}',
  '.sched-settings-group{display:flex;flex-direction:column;gap:9px;padding:12px;background:var(--el);border-radius:9px}',
  '.sched-settings-group__title{font-size:10px;font-weight:800;color:var(--acc2);text-transform:uppercase;letter-spacing:.7px}',
  '.sched-settings-field{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px;color:var(--txt)}',
  '.sched-settings-field>span{color:var(--mut);font-weight:600}',
  '.sched-settings-input{font-family:var(--mono);font-size:12px;font-weight:600;color:var(--txt);background:var(--card);border:1px solid var(--bdr);border-radius:5px;padding:5px 8px;width:92px;text-align:right}',
  '.sched-settings-input:focus{outline:none;border-color:var(--acc)}',
  '.sched-settings-hint{font-size:10px;color:var(--mut);line-height:1.45}',
  '.sched-settings-actions{display:flex;align-items:center;gap:12px;padding-top:2px}',
  '.sched-settings-actions .sched-btn--save{margin-left:0}',
  '.sched-settings-status{font-size:11px;font-weight:600;color:var(--mut)}',
  '.sched-settings-status--ok{color:var(--acc2)}',
  '.sched-settings-status--err{color:#ff6b6b}',
  // Auto-email note: gear on card head + inline banner + overlay textarea/preview
  '.sched-card__gear{padding:2px 8px;min-width:0;line-height:1.1}',
  '.sched-card__note-banner{margin:4px 0 0;padding:7px 10px;background:#fef2f2;border:1px solid #fca5a5;border-radius:6px;color:#dc2626;font-weight:700;font-size:11px;line-height:1.4;word-break:break-word}',
  '.sched-note-textarea{width:100%;text-align:left;resize:vertical;min-height:58px;font-family:inherit;line-height:1.45}',
  '.sched-note-oneshot{justify-content:space-between}',
  '.sched-note-preview{padding:9px 12px;background:#fef2f2;border:1px solid #fca5a5;border-radius:6px;color:#dc2626;font-weight:700;font-size:11px;line-height:1.4;word-break:break-word}',
  // SharePoint workbooks overlay
  '.sched-settings-panel--wide{width:min(640px,96vw)}',
  '.sched-wb-field{justify-content:flex-start}',
  '.sched-wb-input{width:100%;text-align:left;font-family:inherit}',
  '.sched-wb-sheet{display:flex;align-items:center;gap:8px;padding:6px 8px;background:var(--el);border:1px solid var(--bdr);border-radius:5px;margin-bottom:4px}',
  '.sched-wb-sheet label{font-size:11px;color:var(--txt);flex:1;cursor:pointer}',
  '.sched-wb-sheet input[type=text]{width:120px;background:var(--card);border:1px solid var(--bdr);border-radius:4px;padding:3px 6px;font-size:10px;color:var(--txt)}',
  '.sched-wb-saverow{margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
  '.sched-wb-saverow input{background:var(--card);border:1px solid var(--bdr);border-radius:5px;padding:5px 8px;font-size:11px;color:var(--txt);width:160px}',
  '.sched-wb-saved{margin-top:14px}',
  '.sched-wb-saved__title{font-size:10px;font-weight:800;color:var(--acc2);text-transform:uppercase;letter-spacing:.7px;margin-bottom:6px}',
  '.sched-wb-card{background:var(--el);border:1px solid var(--bdr);border-radius:6px;padding:8px 10px;margin-bottom:4px}',
  '.sched-wb-card__head{display:flex;justify-content:space-between;align-items:center;gap:8px}',
  '.sched-wb-card__name{font-size:11px;font-weight:700;color:var(--txt);word-break:break-word}',
  '.sched-wb-card__del{background:none;border:none;color:#f85149;cursor:pointer;font-size:12px;line-height:1}',
  '.sched-wb-card__carriers{font-size:9px;color:var(--mut);margin-top:3px}',
  '.sched-wb-empty{font-size:10px;color:var(--mut)}',
  // Carrier briefing overlay: text/select inputs need more width than numbers
  '.sched-cb-tz{width:170px;text-align:left}',
  '#sched-cb-timezone,#sched-cb-test-operator{width:180px;text-align:left}',
  '#sched-cb-run-info{padding-top:2px}',
].join('\n');

let _cssInjected = false;
function _injectCss() {
  if (_cssInjected) return;
  const s = document.createElement('style');
  s.textContent = _CSS;
  document.head.appendChild(s);
  _cssInjected = true;
}

// ── Data ────────────────────────────────────────────────────────────────────
async function _refresh() {
  if (!window.fleetScheduler || !window.fleetScheduler.getState) return;
  try {
    const st = await window.fleetScheduler.getState();
    // getState() returns the full state object on success. The safeIPC wrapper
    // returns { ok:false, error } only on failure. Accept anything that carries
    // real state (has slots) and isn't an error envelope.
    if (st && st.ok !== false && st.slots) { _state = st; }
    _render();
    _populateTimeInputs();
  } catch (_) {}
}

function _pad(n) { return String(n).padStart(2, '0'); }
function _toTimeStr(h, m) { return _pad(h) + ':' + _pad(m); }

function _render() {
  _rHeader();
  if (!_state) return;
  _rBanner();
  _rChannelCard('sp', _state.sharepoint, _state.slots.sp, _state.nextSlot.sp, _state.enabled.sp);
  _rChannelCard('em', _state.email, _state.slots.email, _state.nextSlot.email, _state.enabled.email);
  _rDbrCard();
  _rAttention();
  _rJobs();
  _rAudit();
}

function _rHeader() {
  const c = _q('sched-clock'), w = _q('sched-weekday-badge'), tz = _q('sched-tz');
  if (c) c.textContent = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  if (w) { const wd = _isWd(); w.textContent = wd ? '\u25cf Weekday \u2014 Active' : '\u25cf Weekend \u2014 Paused'; w.className = 'sched-subtitle ' + (wd ? 'weekday' : 'weekend'); }
  if (tz && _state) tz.textContent = _state.timezone || '';
}

function _rBanner() {
  const info = _q('sched-data-info'), src = _q('sched-sources');
  const d = _state.data || {};
  if (info) info.textContent = (d.rowCount || 0) + ' units \u00b7 ' + _ageStr(d.ageMin);
  if (src) {
    const last = (_state.sharepoint && _state.sharepoint.lastVerified && _state.sharepoint.lastVerified.syncResult) ||
                 (_state.email && _state.email.lastVerified && _state.email.lastVerified.syncResult) || null;
    if (last) src.textContent = (last.sourcesUpdated || []).join(',') + (last.sourcesFailed && last.sourcesFailed.length ? ' (failed: ' + last.sourcesFailed.join(',') + ')' : '');
    else src.textContent = '\u2014';
  }
}

function _rChannelCard(pfx, ch, slots, next, enabled) {
  ch = ch || {};
  const sub = _q('sched-' + pfx + '-sub');
  if (sub) sub.textContent = 'Weekdays ' + (slots || []).map(s => s.label).join(' \u00b7 ');
  const badge = _q('sched-' + pfx + '-badge');
  if (badge) {
    // Prefer an active job's state, else last verified/failure.
    const active = (ch.active && ch.active[0]) || (ch.blockedAuth && ch.blockedAuth[0]) || (ch.uncertain && ch.uncertain[0]) || (ch.retrying && ch.retrying[0]);
    const stateVal = active ? active.state : (ch.lastVerified ? 'completed' : (ch.lastFailure ? ch.lastFailure.state : null));
    badge.innerHTML = _badge(stateVal);
  }
  const last = _q('sched-' + pfx + '-last');
  if (last) last.textContent = ch.lastVerified ? _fmtDT(ch.lastVerified.updatedAt) : '\u2014';
  const nextEl = _q('sched-' + pfx + '-next');
  if (nextEl) nextEl.textContent = next ? (next.label + (next.when === 'today' ? '' : ' (' + next.when + ')')) : '\u2014';
  const fail = _q('sched-' + pfx + '-fail');
  if (fail) fail.textContent = ch.lastFailure ? _fmtDT(ch.lastFailure.updatedAt) : '\u2014';
  const en = _q('sched-' + pfx + '-enabled');
  if (en) en.checked = !!enabled;
}

function _rDbrCard() {
  const slots = _state.slots.dbr || [];
  const sub = _q('sched-dbr-sub');
  if (sub) sub.textContent = 'Weekdays ' + (slots.map(s => s.label).join(' \u00b7 ') || '\u2014');
  const en = _q('sched-dbr-enabled');
  if (en) en.checked = !!(_state.enabled && _state.enabled.dbr);
  const next = _state.nextSlot && _state.nextSlot.dbr;
  const nextEl = _q('sched-dbr-next');
  if (nextEl) nextEl.textContent = next ? (next.label + (next.when === 'today' ? '' : ' (' + next.when + ')')) : '\u2014';
  // Fleet Health pull (ledger channel dbr-afp): last-verified + current-state badge.
  const ch = _state.dbrAfp || {};
  const last = _q('sched-dbr-afp-last');
  if (last) last.textContent = ch.lastVerified ? _fmtDT(ch.lastVerified.updatedAt) : '\u2014';
  const badge = _q('sched-dbr-badge');
  if (badge) {
    const a = (ch.active && ch.active[0]) || (ch.blockedStale && ch.blockedStale[0]) || (ch.retrying && ch.retrying[0]) || null;
    const stateVal = a ? a.state : (ch.lastVerified ? 'completed' : (ch.lastFailure ? 'retry' : null));
    badge.innerHTML = _badge(stateVal);
  }
}

function _jobScopeLabel(j) {
  if (j.channel === 'sharepoint') return 'SharePoint';
  const sc = j.scope || {};
  return (sc.operator || 'ALL') + (sc.domicile && sc.domicile !== 'ALL' ? '/' + sc.domicile : '') + ' \u00b7 ' + (sc.series || '');
}

function _rAttention() {
  const sec = _q('sched-attention-sec'), box = _q('sched-attention');
  if (!box) return;
  const items = [];
  for (const ch of [_state.sharepoint, _state.email]) {
    if (!ch) continue;
    (ch.blockedAuth || []).forEach(j => items.push({ j, kind: 'auth', text: 'OWA sign-in required for ' + _jobScopeLabel(j) }));
    (ch.blockedStale || []).forEach(j => items.push({ j, kind: 'stale', text: 'Blocked (stale data): ' + _jobScopeLabel(j) }));
    (ch.uncertain || []).forEach(j => items.push({ j, kind: 'uncertain', text: 'Delivery unconfirmed: ' + _jobScopeLabel(j) + ' \u2014 confirm in Sent Items' }));
    if (ch.lastFailure && ch.retrying) (ch.retrying || []).forEach(j => items.push({ j, kind: 'retry', text: 'Retrying: ' + _jobScopeLabel(j) + ' (attempt ' + j.attempts + '/' + j.maxAttempts + ')' }));
  }
  if (!items.length) { sec.style.display = 'none'; box.innerHTML = ''; return; }
  sec.style.display = 'flex';
  box.innerHTML = items.map(it => {
    let actions = '';
    if (it.kind === 'auth') actions = '<button class="sched-btn sched-btn--sm" data-act="auth">Authenticate OWA</button>';
    else if (it.kind === 'uncertain') actions =
      '<button class="sched-btn sched-btn--sm" data-act="sent">Sent Items</button>' +
      '<button class="sched-btn sched-btn--sm" data-act="verified" data-job="' + _safe(it.j.jobId) + '">Mark verified</button>' +
      '<button class="sched-btn sched-btn--sm" data-act="notsent" data-job="' + _safe(it.j.jobId) + '">Mark failed</button>';
    else if (it.kind === 'stale') actions = '<button class="sched-btn sched-btn--sm" data-act="retry" data-job="' + _safe(it.j.jobId) + '">Retry</button>';
    return '<div class="sched-attn">' + _safe(it.text) + '<span class="sched-attn__actions">' + actions + '</span></div>';
  }).join('');
}

function _rJobs() {
  const box = _q('sched-jobs');
  if (!box) return;
  const jobs = _state.jobsToday || [];
  if (!jobs.length) { box.innerHTML = '<div class="sched-log-empty">No jobs recorded today.</div>'; return; }
  box.innerHTML = jobs.map(j => {
    const icon = j.channel === 'sharepoint' ? '\ud83d\udce4' : '\ud83d\udce7';
    const recips = j.channel === 'email'
      ? ('to ' + (j.actualRecipients || []).join(', ') + (j.testMode ? ' [TEST intended: ' + (j.intendedRecipients || []).join(', ') + ']' : ''))
      : (j.deliveryResult ? ('verified ' + (j.deliveryResult.workbooksSucceeded || 0) + '/' + (j.deliveryResult.workbooksAttempted || 0) + ' workbooks') : '');
    const canCancel = !['completed', 'failed', 'cancelled'].includes(j.state);
    const canRetry = ['failed', 'partial-failure', 'retry'].includes(j.state);
    let acts = '';
    if (canRetry) acts += '<button class="sched-btn sched-btn--sm" data-act="retry" data-job="' + _safe(j.jobId) + '">Retry</button>';
    if (canCancel) acts += '<button class="sched-btn sched-btn--sm" data-act="cancel" data-job="' + _safe(j.jobId) + '">Cancel</button>';
    return '<div class="sched-job">'
      + '<span class="sched-job__ch">' + icon + (j.testMode ? '\ud83e\uddea' : '') + '</span>'
      + '<span class="sched-job__scope">' + _safe(_jobScopeLabel(j)) + ' @ ' + _safe(j.slotLabel) + '</span>'
      + _badge(j.state)
      + '<span class="sched-job__meta">' + _safe(j.origin) + (j.nextRetryAt ? ' \u00b7 retry ' + _fmtDT(j.nextRetryAt) : '') + '</span>'
      + '<span class="sched-job__recips">' + _safe(recips) + '</span>'
      + '<span class="sched-job__spacer"></span>'
      + '<span class="sched-job__actions">' + acts + '</span>'
      + '</div>';
  }).join('');
}

function _rAudit() {
  const el = _q('sched-log');
  if (!el) return;
  // Flatten the most recent history entries across today's jobs (no bodies/secrets).
  const rows = [];
  (_state.jobsToday || []).forEach(j => {
    (j.history || []).slice(-4).forEach(h => rows.push({ at: h.at, msg: _jobScopeLabel(j) + ' @ ' + j.slotLabel + ': ' + (h.from || 'start') + ' \u2192 ' + h.to + (h.note ? ' (' + h.note + ')' : '') }));
  });
  rows.sort((a, b) => (a.at < b.at ? 1 : -1));
  if (!rows.length) { el.innerHTML = '<div class="sched-log-empty">No audit entries yet.</div>'; return; }
  el.innerHTML = rows.slice(0, 40).map(r => '<div class="sched-log-row"><span class="sched-log-ts">' + _safe(_fmtDT(r.at)) + '</span><span class="sched-log-msg">' + _safe(r.msg) + '</span></div>').join('');
}

// ── Actions ───────────────────────────────────────────────────────────────
async function _guard(fn) {
  if (_busy) return;
  _busy = true;
  try { await fn(); } finally { _busy = false; _refresh(); }
}
function _toast(type, message) { try { bus.emit('ui:toast', { type, message, duration: 4000 }); } catch (_) {} }

async function _runSpNow() {
  await _guard(async () => {
    _toast('info', 'SharePoint push started (verified)...');
    const r = await window.fleetScheduler.runSpNow();
    if (r && r.ok) _toast('success', 'SharePoint push verified');
    else _toast('error', 'SharePoint push not verified: ' + ((r && r.result && (r.result.status || r.result.blocked || r.result.skipped)) || 'see jobs'));
  });
}
async function _runEmailTest() {
  await _guard(async () => {
    const r = await window.fleetScheduler.runEmailTestNow();
    if (r && r.result && r.result.blocked === 'no-test-recipient') { _toast('error', 'Set a test recipient in Settings first'); return; }
    _toast('info', 'Test email run started (goes to test recipient only)');
  });
}
async function _setEnabled(channel, on) {
  await window.fleetScheduler.setEnabled({ [channel]: on });
  const name = channel === 'sp' ? 'SharePoint' : channel === 'dbr' ? 'DBR pull' : 'Email';
  _toast('success', name + ' scheduler ' + (on ? 'enabled' : 'disabled'));
}
function _wireDelegatedActions(root) {
  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.getAttribute('data-act');
    const jobId = btn.getAttribute('data-job');
    if (act === 'auth') return _guard(async () => { await window.fleetScheduler.authenticateOwa(); _toast('info', 'Complete sign-in, then jobs resume on the next slot/catch-up'); });
    if (act === 'sent') return window.fleetScheduler.openSentItems();
    if (act === 'retry' && jobId) return _guard(async () => { const r = await window.fleetScheduler.retry(jobId); _toast(r && r.ok ? 'success' : 'error', r && r.ok ? 'Re-queued' : ('Retry failed: ' + (r && r.error))); });
    if (act === 'cancel' && jobId) return _guard(async () => { const r = await window.fleetScheduler.cancel(jobId); _toast(r && r.ok ? 'success' : 'error', r && r.ok ? 'Cancelled' : ('Cancel failed: ' + (r && r.error))); });
    if (act === 'verified' && jobId) return _guard(async () => { const r = await window.fleetScheduler.resolveUncertain(jobId, true); _toast(r && r.ok ? 'success' : 'error', r && r.ok ? 'Marked verified' : 'Failed'); });
    if (act === 'notsent' && jobId) return _guard(async () => { const r = await window.fleetScheduler.resolveUncertain(jobId, false); _toast(r && r.ok ? 'success' : 'error', r && r.ok ? 'Marked not-sent' : 'Failed'); });
  });
}

// ── Slot config ─────────────────────────────────────────────────────────────
function _hm(str) { const [h, m] = (str || '').split(':').map(Number); return { h: h || 0, m: m || 0 }; }
function _populateTimeInputs() {
  if (!_state) return;
  const sp = _state.slots.sp, em = _state.slots.email;
  const set = (id, v) => { const el = _q(id); if (el && v) el.value = v; };
  if (sp[0]) set('sched-sp-am', _toTimeStr(sp[0].h, sp[0].m));
  if (sp[1]) set('sched-sp-pm', _toTimeStr(sp[1].h, sp[1].m));
  if (em[0]) set('sched-em-am', _toTimeStr(em[0].h, em[0].m));
  if (em[1]) set('sched-em-pm', _toTimeStr(em[1].h, em[1].m));
  const dbr = _state.slots.dbr || [];
  if (dbr[0]) set('sched-dbr-time', _toTimeStr(dbr[0].h, dbr[0].m));
}
async function _saveSlots(type) {
  const amEl = _q('sched-' + (type === 'sp' ? 'sp' : 'em') + '-am');
  const pmEl = _q('sched-' + (type === 'sp' ? 'sp' : 'em') + '-pm');
  if (!amEl || !pmEl) return;
  const am = _hm(amEl.value), pm = _hm(pmEl.value);
  const mk = (t) => ({ h: t.h, m: t.m, label: _toTimeStr(t.h, t.m) });
  const cur = _state ? _state.slots : { sp: [], email: [] };
  const newSlots = {
    sp:    type === 'sp'    ? [mk(am), mk(pm)] : cur.sp,
    email: type === 'email' ? [mk(am), mk(pm)] : cur.email,
  };
  try {
    const result = await settingsBridge.saveScheduleSlots(newSlots);
    if (result && result.ok) { _toast('success', (type === 'sp' ? 'SP' : 'Email') + ' times saved'); _refresh(); }
    else _toast('error', 'Save failed: ' + ((result && result.error) || 'unknown'));
  } catch (e) { _toast('error', 'Save failed: ' + e.message); }
}

// DBR has ONE slot (fires both AFP + DSP). Preserve the current sp/email
// slots in the save payload so saving the DBR time doesn't disturb them.
async function _saveDbrSlot() {
  const el = _q('sched-dbr-time');
  if (!el) return;
  const t = _hm(el.value);
  const slot = { h: t.h, m: t.m, label: _toTimeStr(t.h, t.m) };
  const cur = _state ? _state.slots : { sp: [], email: [] };
  const newSlots = { sp: cur.sp, email: cur.email, dbr: [slot] };
  try {
    const result = await settingsBridge.saveScheduleSlots(newSlots);
    if (result && result.ok) { _toast('success', 'DBR pull time saved'); _refresh(); }
    else _toast('error', 'Save failed: ' + ((result && result.error) || 'unknown'));
  } catch (e) { _toast('error', 'Save failed: ' + e.message); }
}

// ── Scheduler settings gear overlay ──────────────────────────────────────────
// Global config knobs that aren't on the cards: fleet sync interval + the
// data-freshness policy (SP/Email max data age + min rows).
async function _openSettingsOverlay() {
  const ov = _q('sched-settings-overlay');
  if (!ov) return;
  const setStatus = (msg) => { const s = _q('sched-settings-status'); if (s) { s.textContent = msg || ''; s.className = 'sched-settings-status'; } };
  setStatus('');

  // Fleet sync interval
  try {
    const si = await window.settings.getSyncInterval();
    const intEl = _q('sched-set-interval');
    const hintEl = _q('sched-set-interval-hint');
    const eff = (si && typeof si.effectiveMinutes === 'number') ? si.effectiveMinutes : 5;
    if (intEl) intEl.value = (si && typeof si.minutes === 'number') ? si.minutes : eff;
    if (hintEl) hintEl.textContent = (si && typeof si.minutes === 'number')
      ? 'Fleet data refreshes every ' + si.minutes + ' min.'
      : 'Using default (' + eff + ' min). Set a value to override.';
  } catch (_) {}

  // Freshness policy (prefer live getState so it reflects any backend change)
  let fr = _state && _state.freshness;
  try { const st = await window.fleetScheduler.getState(); if (st && st.freshness) { fr = st.freshness; _state = st; } } catch (_) {}
  const sp = (fr && fr.sp) || {}; const em = (fr && fr.email) || {};
  const set = (id, v) => { const el = _q(id); if (el && v != null) el.value = v; };
  set('sched-set-sp-age',  sp.maxDataAgeMin != null ? sp.maxDataAgeMin : 60);
  set('sched-set-sp-rows', sp.minRows      != null ? sp.minRows      : 3);
  set('sched-set-em-age',  em.maxDataAgeMin != null ? em.maxDataAgeMin : 45);
  set('sched-set-em-rows', em.minRows      != null ? em.minRows      : 3);

  ov.style.display = 'flex';
}

function _closeSettingsOverlay() {
  const ov = _q('sched-settings-overlay');
  if (ov) ov.style.display = 'none';
}

async function _saveSettingsOverlay() {
  const statusEl = _q('sched-settings-status');
  const setStatus = (msg, cls) => { if (statusEl) { statusEl.textContent = msg || ''; statusEl.className = 'sched-settings-status' + (cls ? ' sched-settings-status--' + cls : ''); } };
  const numOr = (id, dflt) => { const el = _q(id); const n = el ? Number(el.value) : NaN; return Number.isFinite(n) ? n : dflt; };

  await _guard(async () => {
    setStatus('Saving\u2026', '');
    // 1) Sync interval
    const interval = numOr('sched-set-interval', NaN);
    if (Number.isFinite(interval) && interval >= 1) {
      const r = await window.settings.saveSyncInterval(Math.round(interval));
      if (!(r && r.ok)) throw new Error('sync interval not saved');
    }
    // 2) Freshness policy (merge patch keyed by sp/email)
    const patch = {
      sp:    { maxDataAgeMin: numOr('sched-set-sp-age', 60), minRows: numOr('sched-set-sp-rows', 3) },
      email: { maxDataAgeMin: numOr('sched-set-em-age', 45), minRows: numOr('sched-set-em-rows', 3) },
    };
    const fr = await window.fleetScheduler.setFreshness(patch);
    if (fr && fr.freshness) _state && (_state.freshness = fr.freshness);

    setStatus('Saved \u2713', 'ok');
    _toast('success', 'Scheduler settings saved');
    _refresh();
    setTimeout(_closeSettingsOverlay, 650);
  }).catch((e) => { setStatus('Save failed: ' + (e && e.message || e), 'err'); _toast('error', 'Scheduler settings save failed'); });
}

// ── Auto-email note (gear on the Email card) ────────────────────────────────
// Stored via settings keys autoEmailNote / autoEmailNoteOneShot — read fresh
// by the scheduler on every auto-send, so edits take effect on the next slot.
function _updateNotePreview() {
  const txt = (_q('sched-note-text') ? _q('sched-note-text').value : '').trim();
  const pv = _q('sched-note-preview');
  if (!pv) return;
  if (txt) { pv.textContent = 'NOTE: ' + txt; pv.style.display = ''; }
  else { pv.style.display = 'none'; }
}
// Keep the small inline banner on the card in sync with the saved note.
async function _refreshNoteBanner() {
  const banner = _q('sched-em-note-banner');
  if (!banner) return;
  try {
    const all = await settingsBridge.getAll();
    const note = (all && all.autoEmailNote) ? String(all.autoEmailNote).trim() : '';
    if (note) { banner.textContent = 'NOTE: ' + note; banner.style.display = ''; }
    else { banner.style.display = 'none'; banner.textContent = ''; }
  } catch (_) {}
}
async function _openNoteOverlay() {
  const ov = _q('sched-note-overlay');
  if (!ov) return;
  const st = _q('sched-note-status'); if (st) { st.textContent = ''; st.className = 'sched-settings-status'; }
  try {
    const all = await settingsBridge.getAll();
    const s = all || {};
    const t = _q('sched-note-text'); if (t) t.value = s.autoEmailNote || '';
    const o = _q('sched-note-oneshot'); if (o) o.checked = !!s.autoEmailNoteOneShot;
  } catch (_) {}
  _updateNotePreview();
  ov.style.display = 'flex';
}
function _closeNoteOverlay() {
  const ov = _q('sched-note-overlay');
  if (ov) ov.style.display = 'none';
}
async function _saveNote() {
  const st = _q('sched-note-status');
  const setStatus = (msg, cls) => { if (st) { st.textContent = msg || ''; st.className = 'sched-settings-status' + (cls ? ' sched-settings-status--' + cls : ''); } };
  const note = (_q('sched-note-text') ? _q('sched-note-text').value : '').trim();
  if (!note) { setStatus('Enter a note first, or use Clear note', 'err'); return; }
  await _guard(async () => {
    const oneShot = !!(_q('sched-note-oneshot') && _q('sched-note-oneshot').checked);
    await settingsBridge.save('autoEmailNote', note);
    await settingsBridge.save('autoEmailNoteOneShot', oneShot);
    setStatus('Saved \u2713' + (oneShot ? ' (one-time)' : ''), 'ok');
    _toast('success', 'Auto-email note saved');
    _refreshNoteBanner();
    setTimeout(_closeNoteOverlay, 650);
  }).catch((e) => { setStatus('Save failed: ' + (e && e.message || e), 'err'); _toast('error', 'Auto-email note save failed'); });
}
async function _clearNote() {
  const st = _q('sched-note-status');
  const setStatus = (msg, cls) => { if (st) { st.textContent = msg || ''; st.className = 'sched-settings-status' + (cls ? ' sched-settings-status--' + cls : ''); } };
  await _guard(async () => {
    const t = _q('sched-note-text'); if (t) t.value = '';
    const o = _q('sched-note-oneshot'); if (o) o.checked = false;
    _updateNotePreview();
    await settingsBridge.save('autoEmailNote', '');
    await settingsBridge.save('autoEmailNoteOneShot', false);
    setStatus('Note cleared', 'ok');
    _toast('info', 'Auto-email note cleared');
    _refreshNoteBanner();
  }).catch((e) => { setStatus('Clear failed: ' + (e && e.message || e), 'err'); });
}

// ── SharePoint Workbooks (gear on the SP Push card) ──────────────────────────
// Paste an Excel URL -> discover sheets -> pick sheet(s)+operator -> save into
// spBridge config.workbooks[]. The SP push engine reads these targets.
function _wbSetStatus(msg, cls) {
  const el = _q('sched-wb-status');
  if (el) { el.textContent = msg || ''; el.className = 'sched-settings-status' + (cls ? ' sched-settings-status--' + cls : ''); }
}
// GRASP transport status text (Settings overlay on the SP Push card).
function _graspStatusText(st) {
  if (!st) return '';
  const auto = st.transport === 'auto';
  let t = '';
  if (st.state === 'ready') t = st.writesApproved ? 'GRASP connected. Pushes use GRASP.' : 'GRASP connected, writes not approved yet. Pushes use the browser until you approve.';
  else if (st.state === 'auth-needed') t = 'GRASP needs a fresh Midway sign-in. Sign in with Midway, then Recheck.' + (auto ? ' Pushes use the browser until then.' : '');
  else if (st.state === 'binary-missing') t = 'GRASP is not installed (grasp-mcp.exe not found). Pushes use the browser.';
  else if (st.state === 'unavailable') t = 'GRASP is not responding. ' + (st.transport === 'grasp' ? 'Pushes are blocked.' : 'Pushes use the browser.');
  if (st.lastRun && st.lastRun.fellBack) t += (t ? ' ' : '') + 'Last push used the browser (GRASP: ' + String(st.lastRun.code || 'none') + ').';
  return t;
}
async function _refreshTransport(refresh) {
  const sel = _q('sched-sp-transport'); const txt = _q('sched-sp-transport-text');
  const ap = _q('sched-sp-grasp-approve'); const note = _q('sched-sp-backup-note');
  try {
    const st = await spBridge.transportStatus({ refresh: !!refresh });
    if (note) note.textContent = 'GRASP backups are kept in ' + String((st && st.backupDir) || 'the app data folder') + ' (last 5 per workbook).';
    if (sel && st && st.transport) sel.value = st.transport;
    if (txt) txt.textContent = _graspStatusText(st);
    if (ap) ap.style.display = (st && st.state === 'ready' && !st.writesApproved && st.transport !== 'browser') ? '' : 'none';
  } catch (_) { if (txt) txt.textContent = ''; }
}
async function _setTransport() {
  const sel = _q('sched-sp-transport'); if (!sel) return;
  try { await spBridge.setTransport(sel.value); } catch (_) {}
  await _refreshTransport(true);
}
async function _approveGrasp() {
  if (!window.confirm('Allow GRASP to write to the shared SharePoint workbooks? Each push first saves a backup of the workbook locally.')) return;
  try { await spBridge.approveGraspWrites({ confirm: true }); } catch (_) {}
  await _refreshTransport(true);
}
async function _openWbOverlay() {
  const ov = _q('sched-wb-overlay');
  if (!ov) return;
  _refreshTransport(false);
  _wbSetStatus('');
  const res = _q('sched-wb-results'); if (res) res.style.display = 'none';
  const list = _q('sched-wb-sheets-list'); if (list) list.innerHTML = '';
  await _renderSavedWorkbooks();
  ov.style.display = 'flex';
}
function _closeWbOverlay() {
  const ov = _q('sched-wb-overlay');
  if (ov) ov.style.display = 'none';
}
async function _wbDiscover() {
  const urlEl = _q('sched-wb-url');
  const url = (urlEl ? urlEl.value : '').trim();
  if (!url) { _wbSetStatus('Paste a SharePoint Excel URL first', 'err'); return; }
  const btn = _q('sched-wb-discover');
  const resultsDiv = _q('sched-wb-results');
  const sheetsDiv  = _q('sched-wb-sheets-list');
  if (btn) { btn.disabled = true; btn.textContent = 'Discovering\u2026'; }
  _wbSetStatus('Discovering\u2026', '');
  try {
    let result;
    try { result = await spBridge.discoverSheets(url); }
    catch (err) { _wbSetStatus('IPC error: ' + (err && err.message || err), 'err'); return; }
    if (!result || !result.ok) { _wbSetStatus((result && result.error) || 'Could not discover sheets', 'err'); return; }
    if (resultsDiv) resultsDiv.style.display = '';
    if (sheetsDiv) {
      sheetsDiv.innerHTML = (result.sheets || []).map((s, i) =>
        '<div class="sched-wb-sheet">'
        + '<input type="checkbox" id="sched-sh-' + i + '" data-sheet="' + _safe(s.xmlFile || s.name) + '" data-name="' + _safe(s.name) + '" data-header="' + _safe(s.headerRow) + '" />'
        + '<label for="sched-sh-' + i + '"><strong>' + _safe(s.name) + '</strong> <span style="color:var(--mut)">(' + _safe(s.xmlFile || '?') + ')</span> header: ' + _safe(s.headerRow) + '</label>'
        + '<input type="text" placeholder="Operator" id="sched-op-' + i + '" />'
        + '</div>'
      ).join('');
      sheetsDiv.innerHTML += '<div class="sched-wb-saverow"><input type="text" id="sched-wb-domicile" placeholder="Domicile (ABE40, AVP40\u2026)" /><button class="sched-btn sched-btn--save" id="sched-wb-save">\u2713 Save workbook config</button></div>';
      const saveBtn = _q('sched-wb-save');
      if (saveBtn) saveBtn.addEventListener('click', () => _wbSave(url, result, sheetsDiv));
    }
    _wbSetStatus((result.sheets || []).length + ' sheet(s) found', 'ok');
  } catch (e) {
    _wbSetStatus('Failed: ' + (e && e.message || e), 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Load sheets'; }
  }
}
async function _wbSave(url, result, sheetsDiv) {
  const checks = sheetsDiv.querySelectorAll('input[type=checkbox]:checked');
  if (!checks.length) { _wbSetStatus('Select at least one sheet', 'err'); return; }
  await _guard(async () => {
    const carriers = [];
    checks.forEach((cb) => {
      const sheet = cb.dataset.sheet;
      const headerRow = parseInt(cb.dataset.header || '16', 10);
      const opInput = cb.closest('.sched-wb-sheet').querySelector('input[type=text]');
      const operator = opInput ? opInput.value.trim().toUpperCase() : '';
      carriers.push({ code: (operator || cb.dataset.name || 'DEFAULT').toUpperCase(), sheet: sheet, sheetName: cb.dataset.name || sheet, headerRow });
    });
    const domEl = _q('sched-wb-domicile');
    const workbook = {
      name: url.split('file=')[1] ? decodeURIComponent(url.split('file=')[1].split('&')[0]) : 'Workbook',
      domicile: (domEl ? domEl.value.trim().toUpperCase() : '') || '',
      path: result.filePath || url,
      carriers,
      headerRow: carriers[0].headerRow,
    };
    const existing = await spBridge.getConfig();
    const workbooks = (existing && existing.workbooks) || [];
    workbooks.push(workbook);
    await spBridge.saveConfig(Object.assign({}, existing, { workbooks }));
    _wbSetStatus('Saved: ' + workbook.name, 'ok');
    _toast('success', 'Workbook saved: ' + workbook.name);
    _renderSavedWorkbooks();
  }).catch((e) => { _wbSetStatus('Save failed: ' + (e && e.message || e), 'err'); });
}
async function _renderSavedWorkbooks() {
  const div = _q('sched-wb-saved');
  if (!div) return;
  let workbooks = [];
  try { const cfg = await spBridge.getConfig(); workbooks = (cfg && cfg.workbooks) || []; } catch (_) {}
  if (!workbooks.length) { div.innerHTML = '<div class="sched-wb-empty">No workbooks configured yet.</div>'; return; }
  div.innerHTML = '<div class="sched-wb-saved__title">Saved workbooks</div>'
    + workbooks.map((wb, i) =>
      '<div class="sched-wb-card"><div class="sched-wb-card__head">'
      + '<div class="sched-wb-card__name">' + _safe(wb.name) + '</div>'
      + '<button class="sched-wb-card__del" data-wb-del="' + i + '" title="Remove">\u2715</button></div>'
      + '<div class="sched-wb-card__carriers">' + _safe((wb.carriers || []).map((c) => c.code + ' \u2192 ' + (c.sheetName || c.sheet)).join(' | ')) + '</div>'
      + '</div>'
    ).join('');
  div.querySelectorAll('button[data-wb-del]').forEach((b) => {
    b.addEventListener('click', () => _removeWorkbook(parseInt(b.getAttribute('data-wb-del'), 10)));
  });
}
async function _removeWorkbook(idx) {
  await _guard(async () => {
    const cfg = await spBridge.getConfig();
    const workbooks = (cfg && cfg.workbooks) || [];
    workbooks.splice(idx, 1);
    await spBridge.saveConfig(Object.assign({}, cfg, { workbooks }));
    _renderSavedWorkbooks();
    _toast('info', 'Workbook removed');
  }).catch(() => {});
}

// ── Daily Carrier Briefing (header button overlay) ───────────────────────────
// AI-written fleet snapshot + safety tip posted to each operator's carrier
// channel once a day. Config persists via slackBridge.*BriefingConfig.
function _cbStatus(msg, cls) {
  const el = _q('sched-cb-status');
  if (el) { el.textContent = msg || ''; el.className = 'sched-settings-status' + (cls ? ' sched-settings-status--' + cls : ''); }
}
function _cbCollect() {
  return {
    enabled: !!(_q('sched-cb-enabled') && _q('sched-cb-enabled').checked),
    sendTime: (_q('sched-cb-send-time') ? _q('sched-cb-send-time').value : '').trim(),
    timezone: (_q('sched-cb-timezone') ? _q('sched-cb-timezone').value : '').trim(),
    includeDown: !!(_q('sched-cb-inc-down') && _q('sched-cb-inc-down').checked),
    includeFlagged: !!(_q('sched-cb-inc-flagged') && _q('sched-cb-inc-flagged').checked),
    includeActive: !!(_q('sched-cb-inc-active') && _q('sched-cb-inc-active').checked),
    includeDomiciles: !!(_q('sched-cb-inc-domiciles') && _q('sched-cb-inc-domiciles').checked),
    riskThreshold: parseInt(_q('sched-cb-risk-threshold') ? _q('sched-cb-risk-threshold').value : '', 10),
    tipEnabled: !!(_q('sched-cb-tip-enabled') && _q('sched-cb-tip-enabled').checked),
  };
}
function _cbApply(cfg) {
  cfg = cfg || {};
  const set = (id, prop, val) => { const el = _q(id); if (el) el[prop] = val; };
  set('sched-cb-enabled', 'checked', !!cfg.enabled);
  set('sched-cb-send-time', 'value', cfg.sendTime || '07:00');
  set('sched-cb-timezone', 'value', cfg.timezone || 'America/New_York');
  set('sched-cb-inc-down', 'checked', cfg.includeDown !== false);
  set('sched-cb-inc-flagged', 'checked', cfg.includeFlagged !== false);
  set('sched-cb-inc-active', 'checked', cfg.includeActive !== false);
  set('sched-cb-inc-domiciles', 'checked', cfg.includeDomiciles !== false);
  set('sched-cb-risk-threshold', 'value', (cfg.riskThreshold != null ? cfg.riskThreshold : 80));
  set('sched-cb-tip-enabled', 'checked', cfg.tipEnabled !== false);
  const runInfo = _q('sched-cb-run-info');
  if (runInfo) {
    const tz = cfg.timezone || 'America/New_York';
    const t  = cfg.sendTime || '07:00';
    runInfo.textContent = cfg.enabled
      ? ('Enabled \u2014 sends daily at ' + t + ' ' + tz + ' to each mapped carrier channel.')
      : 'Disabled \u2014 enable to send a daily briefing.';
  }
}
async function _cbSave() {
  try {
    const saved = await slackBridge.saveBriefingConfig(_cbCollect());
    _cbApply(saved);
    return true;
  } catch (e) { _cbStatus('Save failed: ' + (e && e.message || e), 'err'); return false; }
}
function _populateCbTestOperators() {
  const sel = _q('sched-cb-test-operator');
  if (!sel) return;
  let ops = [];
  try {
    const rows = (state.slice('fleet').rows) || [];
    const seen = {};
    rows.forEach((r) => { const o = String(r.operator || '').trim().toUpperCase(); if (o) seen[o] = true; });
    ops = Object.keys(seen).sort();
  } catch (_) {}
  const prev = sel.value;
  sel.innerHTML = '<option value="">Auto (first mapped)</option>'
    + ops.map((o) => '<option value="' + _safe(o) + '">' + _safe(o) + '</option>').join('');
  if (prev && ops.indexOf(prev) !== -1) sel.value = prev;
}
function _wireCarrierBriefing() {
  const saveBtn   = _q('sched-cb-save');
  const testBtn   = _q('sched-cb-test-btn');
  const runNowBtn = _q('sched-cb-runnow-btn');
  if (!saveBtn) return;

  let _t = null;
  const autoSave = () => { clearTimeout(_t); _t = setTimeout(_cbSave, 400); };
  ['sched-cb-enabled', 'sched-cb-inc-down', 'sched-cb-inc-flagged', 'sched-cb-inc-active', 'sched-cb-inc-domiciles', 'sched-cb-tip-enabled']
    .forEach((id) => { const el = _q(id); if (el) el.addEventListener('change', autoSave); });
  ['sched-cb-send-time', 'sched-cb-timezone', 'sched-cb-risk-threshold']
    .forEach((id) => { const el = _q(id); if (el) el.addEventListener('input', autoSave); });

  saveBtn.addEventListener('click', async () => { if (await _cbSave()) _cbStatus('Saved \u2713', 'ok'); });

  if (testBtn) testBtn.addEventListener('click', async () => {
    testBtn.disabled = true; const orig = testBtn.textContent; testBtn.textContent = 'Sending\u2026';
    try {
      await _cbSave();
      const opSel = _q('sched-cb-test-operator');
      const chosenOp = opSel ? (opSel.value || '').trim() : '';
      const res = await slackBridge.sendBriefingTest(chosenOp ? { operator: chosenOp } : {});
      if (res && res.sent) _cbStatus('\uD83E\uDDEA Test sent to your Slack DM (' + (res.aiWritten ? 'AI-written' : 'fallback') + ') for ' + (res.operator || '') + '.', 'ok');
      else _cbStatus('Test not sent: ' + ((res && res.reason) || 'unknown') + '.', 'err');
    } catch (e) { _cbStatus('Test failed: ' + (e && e.message || e), 'err'); }
    finally { testBtn.disabled = false; testBtn.textContent = orig; }
  });

  if (runNowBtn) runNowBtn.addEventListener('click', async () => {
    if (!confirm('Post the briefing to ALL mapped carrier channels now? This sends live messages to carriers.')) return;
    runNowBtn.disabled = true; const orig = runNowBtn.textContent; runNowBtn.textContent = 'Running\u2026';
    try {
      await _cbSave();
      const res = await slackBridge.runBriefingNow();
      const sent = (res && res.results || []).filter((r) => r.sent).length;
      const total = (res && res.results || []).length;
      _cbStatus('Posted ' + sent + '/' + total + ' carrier briefing(s).', sent ? 'ok' : 'err');
    } catch (e) { _cbStatus('Run failed: ' + (e && e.message || e), 'err'); }
    finally { runNowBtn.disabled = false; runNowBtn.textContent = orig; }
  });

  slackBridge.getBriefingConfig().then((cfg) => _cbApply(cfg)).catch(() => _cbApply({}));
  _populateCbTestOperators();
}
async function _openCbOverlay() {
  const ov = _q('sched-cb-overlay');
  if (!ov) return;
  _cbStatus('');
  try { const cfg = await slackBridge.getBriefingConfig(); _cbApply(cfg); } catch (_) {}
  _populateCbTestOperators();
  ov.style.display = 'flex';
}
function _closeCbOverlay() {
  const ov = _q('sched-cb-overlay');
  if (ov) ov.style.display = 'none';
}

// DBR pull dataAsOf (ISO time of the last AAP build) -> local "M/D HH:MM"; other strings as-is.
function _asOfLabel(v) {
  if (!v) return '?';
  const d = /T\d/.test(String(v)) ? new Date(v) : null;
  if (!d || isNaN(d.getTime())) return String(v);
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

async function _runDbrNow() {
  await _guard(async () => {
    _toast('info', 'DBR pull started (Fleet Health build + AI drafts)...');
    const r = await window.fleetScheduler.runDbrNow();
    const res = r && r.result;
    const x = res && res.fleetHealth;
    if (!x) { _toast('error', 'DBR pull failed to start'); return; }
    let msg;
    if (x.state === 'ok') {
      msg = 'Fleet Health: ' + (x.rowCount != null ? x.rowCount + ' rows' : 'built')
        + (x.downRows != null ? ', ' + x.downRows + ' with units down' : '')
        + (x.drafts ? ', ' + x.drafts.drafted + '/' + x.drafts.eligible + ' AI drafts' + (x.drafts.failed ? ' (' + x.drafts.failed + ' failed)' : '') : '');
    } else if (x.state === 'not-ready') msg = 'Fleet Health: waiting for today\'s fleet sync (last ' + _asOfLabel(x.dataAsOf) + ') \u2014 will retry';
    else if (x.state === 'skipped') msg = 'Fleet Health: ' + x.skipped;
    else if (x.state === 'failed' || x.state === 'error') msg = 'Fleet Health: failed' + (x.error ? ' (' + x.error + ')' : (x.failed ? ' (' + x.failed + ')' : ''));
    else msg = 'Fleet Health: ' + x.state;
    _toast(x.state === 'ok' ? 'success' : 'warning', msg);
  });
}

// ── Tick ──────────────────────────────────────────────────────────────────
function _startTick() {
  _stopTick();
  _tickTimer = setInterval(() => {
    if (_el && _el.style.display !== 'none') { _rHeader(); }
  }, 1000);
}
function _stopTick() { if (_tickTimer) { clearInterval(_tickTimer); _tickTimer = null; } }

// ── init ──────────────────────────────────────────────────────────────────
export function init(container) {
  _injectCss();
  _el = document.createElement('div');
  _el.id        = 'view-schedulers';
  _el.className = 'view view--schedulers';
  _el.style.display = 'none';
  _el.innerHTML = _viewHtml();
  container.appendChild(_el);

  const bind = (id, ev, fn) => { const el = _q(id); if (el) el.addEventListener(ev, fn); };
  bind('sched-back', 'click', () => bus.emit('ui:view-change', { from: 'schedulers', to: 'fleet' }));
  bind('sched-sp-trigger', 'click', _runSpNow);
  bind('sched-em-test', 'click', _runEmailTest);
  bind('sched-owa-auth', 'click', () => _guard(async () => { await window.fleetScheduler.authenticateOwa(); _toast('info', 'Sign-in window opened'); }));
  bind('sched-owa-sent', 'click', () => window.fleetScheduler.openSentItems());
  bind('sched-sp-save', 'click', () => _saveSlots('sp'));
  bind('sched-em-save', 'click', () => _saveSlots('email'));
  bind('sched-sp-enabled', 'change', (e) => _setEnabled('sp', e.target.checked));
  bind('sched-em-enabled', 'change', (e) => _setEnabled('email', e.target.checked));
  bind('sched-dbr-save', 'click', _saveDbrSlot);
  bind('sched-dbr-trigger', 'click', _runDbrNow);
  bind('sched-dbr-enabled', 'change', (e) => _setEnabled('dbr', e.target.checked));
  // Scheduler settings gear overlay
  bind('sched-settings-btn', 'click', _openSettingsOverlay);
  bind('sched-settings-close', 'click', _closeSettingsOverlay);
  bind('sched-settings-save', 'click', _saveSettingsOverlay);
  const _ov = _q('sched-settings-overlay');
  if (_ov) _ov.addEventListener('click', (e) => { if (e.target === _ov) _closeSettingsOverlay(); });
  // Auto-email note overlay (gear on the Email card)
  bind('sched-em-note-btn', 'click', _openNoteOverlay);
  bind('sched-note-close', 'click', _closeNoteOverlay);
  bind('sched-note-save', 'click', _saveNote);
  bind('sched-note-clear', 'click', _clearNote);
  bind('sched-note-text', 'input', _updateNotePreview);
  const _nov = _q('sched-note-overlay');
  if (_nov) _nov.addEventListener('click', (e) => { if (e.target === _nov) _closeNoteOverlay(); });
  _refreshNoteBanner();
  // SharePoint workbooks overlay (gear on the SP Push card)
  bind('sched-sp-wb-btn', 'click', _openWbOverlay);
  bind('sched-wb-close', 'click', _closeWbOverlay);
  bind('sched-wb-discover', 'click', _wbDiscover);
  bind('sched-sp-transport', 'change', _setTransport);
  bind('sched-sp-transport-recheck', 'click', () => _refreshTransport(true));
  bind('sched-sp-grasp-approve', 'click', _approveGrasp);
  const _wov = _q('sched-wb-overlay');
  if (_wov) _wov.addEventListener('click', (e) => { if (e.target === _wov) _closeWbOverlay(); });
  // Daily Carrier Briefing overlay (header button)
  bind('sched-cb-btn', 'click', _openCbOverlay);
  bind('sched-cb-close', 'click', _closeCbOverlay);
  const _cbov = _q('sched-cb-overlay');
  if (_cbov) _cbov.addEventListener('click', (e) => { if (e.target === _cbov) _closeCbOverlay(); });
  _wireCarrierBriefing();
  _wireDelegatedActions(_el);

  // SP push progress bar (informational only — status of record is the ledger).
  bus.on('sp:progress', (p) => {
    if (!_el || _el.style.display === 'none') return;
    const pr = _q('sched-sp-progress'), br = _q('sched-sp-bar'), me = _q('sched-sp-msg');
    if (pr) pr.style.display = 'flex';
    if (me) me.textContent = (p && p.message) || '';
    if (br) { const cur = parseFloat(br.style.width) || 0; br.style.width = Math.min(cur + 8, 90) + '%'; }
  });
  // Live job-state updates from the pipeline -> refresh authoritative state.
  if (window.fleetScheduler && window.fleetScheduler.onJobUpdate) window.fleetScheduler.onJobUpdate(() => { if (_el && _el.style.display !== 'none') _refresh(); });

  bus.on('ui:view-change', ({ to }) => {
    if (to === 'settings') return; // Settings is an overlay, not a view
    const vis = to === 'schedulers';
    _el.style.display = vis ? 'flex' : 'none';
    if (vis) { _refresh().then(() => _populateTimeInputs()); _startTick(); }
    else _stopTick();
  });

  _refresh().then(() => _populateTimeInputs());
}
