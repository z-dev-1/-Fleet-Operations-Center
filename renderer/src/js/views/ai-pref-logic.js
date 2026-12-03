/**
 * ai-pref-logic.js — pure helpers for Settings → AI Config → "Active AI".
 *
 * No imports and no DOM globals, so tests/ai-pref-settings.test.js can import
 * it directly (no jsdom in this repo). settings.js renders the HTML strings and
 * calls applyChipStyles(document, pref) / readAkiForm / mergeAiSettings.
 *
 * Preference values must match src/orcha/relay.js VALID_PREFERENCES.
 * Aki settings persist to settings.ai.aki (read by perf-flags loadAiAki).
 */

export const AI_PREF_MODES = Object.freeze([
  { value: 'auto',       id: 'ai-chip-auto',       label: 'Auto (fallback chain)',     accent: '#58a6ff',
    hint: 'Auto: tries Orcha first, falls back to Claude Code if quota is exceeded.' },
  { value: 'orcha',      id: 'ai-chip-orcha',      label: 'Orcha only',                accent: '#22c55e',
    hint: 'Orcha only: no Claude fallback. AI is unavailable if Orcha quota runs out.' },
  { value: 'claude',     id: 'ai-chip-claude',     label: 'Claude Code only',          accent: '#818cf8',
    hint: 'Claude Code only: skips Orcha, uses Cecelia shared Bedrock via claude -p.' },
  { value: 'balanced',   id: 'ai-chip-balanced',   label: 'Balanced (Orcha + Claude)', accent: '#f0a800',
    hint: 'Balanced: runs Orcha + Claude as two lanes — when one is busy the next request uses the other, so work goes faster. If one is down, everything uses the other automatically.' },
  { value: 'balanced3',  id: 'ai-chip-balanced3',  label: 'Balanced (all 3)',          accent: '#f0a800',
    hint: 'Balanced (all 3): runs Orcha, Claude and Aki as three lanes — each request goes to the least-busy healthy lane, and if it fails the other two are tried in turn.' },
  { value: 'aki',        id: 'ai-chip-aki',        label: 'Aki only',                  accent: '#f472b6',
    hint: 'Aki only: every request goes to Aki. No fallback — AI is unavailable if Aki is down. If the Aki lane is turned off below, the Auto chain is used instead.' },
  { value: 'aki-orcha',  id: 'ai-chip-aki-orcha',  label: 'Dual: Aki + Orcha',         accent: '#f472b6',
    hint: 'Dual: Aki + Orcha: two lanes — the least-busy one answers and the other takes over if it fails. If both fail, Claude Code is tried once as a safety net.' },
  { value: 'aki-claude', id: 'ai-chip-aki-claude', label: 'Dual: Aki + Claude',        accent: '#f472b6',
    hint: 'Dual: Aki + Claude: two lanes — the least-busy one answers and the other takes over if it fails. If both fail, Orcha is tried as a safety net.' },
  { value: 'quick',        id: 'ai-chip-quick',        label: 'Quick only',             accent: '#38bdf8',
    hint: 'Quick only: every request goes to Amazon Quick. If Quick is down or not connected, Orcha and then Claude Code answer instead.' },
  { value: 'quick-orcha',  id: 'ai-chip-quick-orcha',  label: 'Dual: Quick + Orcha',    accent: '#38bdf8',
    hint: 'Dual: Quick + Orcha: two lanes — the less busy one answers and the other takes over if it fails. If both fail, Claude Code is tried once.' },
  { value: 'quick-claude', id: 'ai-chip-quick-claude', label: 'Dual: Quick + Claude',   accent: '#38bdf8',
    hint: 'Dual: Quick + Claude: two lanes — the less busy one answers and the other takes over if it fails. If both fail, Orcha is tried.' },
  { value: 'balanced-all', id: 'ai-chip-balanced-all', label: 'Balanced (all 4)',       accent: '#38bdf8',
    hint: 'Runs Orcha, Claude, Aki and Quick as four lanes. Each request goes to the least-busy healthy lane, and if it fails the others are tried in turn.' },
]);

export const AKI_MODES = Object.freeze(['balanced3', 'aki', 'aki-orcha', 'aki-claude', 'balanced-all']);

export function modeIncludesAki(pref) {
  return AKI_MODES.indexOf(pref) !== -1;
}

export const QUICK_MODES = Object.freeze(['quick', 'quick-orcha', 'quick-claude', 'balanced-all']);

export function modeIncludesQuick(pref) {
  return QUICK_MODES.indexOf(pref) !== -1;
}

export function prefHint(pref) {
  const m = AI_PREF_MODES.find((x) => x.value === pref);
  return m ? m.hint : '';
}

// Same inline chip style as the original four hard-coded <label>s.
const CHIP_STYLE = 'display:flex;align-items:center;gap:5px;cursor:pointer;padding:5px 10px;border-radius:6px;border:1px solid var(--bdr);font-size:11px;transition:border-color .2s';

export function activeAiChipsHtml() {
  return AI_PREF_MODES.map((m) =>
    `<label style="${CHIP_STYLE}" id="${m.id}">\n` +
    `                <input type="radio" name="ai-pref" value="${m.value}" style="accent-color:${m.accent}"> ${m.label}\n` +
    `              </label>`
  ).join('\n              ');
}

export const AKI_UNTRUSTED_LABEL = 'Allow emails, attachments and links to go to Aki';
export const AKI_UNTRUSTED_HINT = 'Used only when an Aki mode is selected. Aki may run tools on this content; app actions still need your typed command.';

export function akiUntrustedHtml() {
  return `<label for="ai-aki-untrusted" style="display:flex;align-items:center;gap:6px;margin-top:8px;font-size:11px;cursor:pointer">
              <input type="checkbox" id="ai-aki-untrusted"> ${AKI_UNTRUSTED_LABEL}
            </label>
            <div id="ai-aki-untrusted-hint" style="margin-top:3px;font-size:10px;color:#6e7681;font-style:italic">${AKI_UNTRUSTED_HINT}</div>`;
}

export function akiSettingsHtml() {
  const opts = [1, 2, 3, 4].map((n) => `<option value="${n}">${n}</option>`).join('');
  return `<!-- Aki subsection -->
          <div style="border:1px solid var(--bdr);border-radius:6px;padding:10px 12px;margin-bottom:12px">
            <div style="font-size:9px;font-weight:700;color:#8b949e;text-transform:uppercase;letter-spacing:.08em;margin-bottom:8px">🦊 Aki</div>
            <label for="ai-aki-enabled" style="display:flex;align-items:center;gap:6px;font-size:11px;cursor:pointer">
              <input type="checkbox" id="ai-aki-enabled"> Aki lane enabled
            </label>
            <div class="sd-row" style="margin-top:6px">
              <div class="sd-field">
                <label class="sd-label" for="ai-aki-profile">Profile</label>
                <input class="sd-input" id="ai-aki-profile" placeholder="(Aki default)"/>
              </div>
              <div class="sd-field">
                <label class="sd-label" for="ai-aki-model">Model</label>
                <input class="sd-input" id="ai-aki-model" placeholder="(Aki default)"/>
              </div>
            </div>
            <div class="sd-row" style="margin-top:6px">
              <div class="sd-field">
                <label class="sd-label" for="ai-aki-concurrency">Parallel workers</label>
                <select class="sd-input" id="ai-aki-concurrency" style="width:80px">${opts}</select>
              </div>
              <div class="sd-field">
                <label class="sd-label" for="ai-aki-timeout">Timeout (seconds)</label>
                <input class="sd-input" id="ai-aki-timeout" type="number" min="10" max="600" placeholder="120" style="width:80px"/>
              </div>
            </div>
            <div style="margin-top:4px;font-size:10px;color:#6e7681;font-style:italic">Runs aki --cli one request at a time per worker. Blank profile/model = Aki's own defaults.</div>
          </div>`;
}

export const QUICK_UNTRUSTED_LABEL = 'Allow emails, attachments and links to go to Quick';
export const QUICK_UNTRUSTED_HINT = 'Includes inbox triage, email replies, Slack DMs and channel messages from other people, and carrier replies. Used only when a Quick mode is selected. Quick keeps these chats in your Quick history for 365 days.';

/** Never auto-ticked: allowUntrustedAfterPick only touches the Aki box. */
export function quickUntrustedHtml() {
  return `<label for="ai-quick-untrusted" style="display:flex;align-items:center;gap:6px;margin-top:8px;font-size:11px;cursor:pointer">
              <input type="checkbox" id="ai-quick-untrusted"> ${QUICK_UNTRUSTED_LABEL}
            </label>
            <div id="ai-quick-untrusted-hint" style="margin-top:3px;font-size:10px;color:#6e7681;font-style:italic">${QUICK_UNTRUSTED_HINT}</div>`;
}

export function quickSettingsHtml() {
  const opts = [1, 2].map((n) => `<option value="${n}">${n}</option>`).join('');
  return `<!-- Amazon Quick subsection -->
          <div style="border:1px solid var(--bdr);border-radius:6px;padding:10px 12px;margin-bottom:12px">
            <div style="font-size:9px;font-weight:700;color:#8b949e;text-transform:uppercase;letter-spacing:.08em;margin-bottom:8px">⚡ Amazon Quick</div>
            <label for="ai-quick-enabled" style="display:flex;align-items:center;gap:6px;font-size:11px;cursor:pointer">
              <input type="checkbox" id="ai-quick-enabled"> Quick lane enabled
            </label>
            <div class="sd-row" style="margin-top:6px">
              <div class="sd-field">
                <label class="sd-label" for="ai-quick-concurrency">Parallel conversations</label>
                <select class="sd-input" id="ai-quick-concurrency" style="width:80px">${opts}</select>
              </div>
              <div class="sd-field">
                <label class="sd-label" for="ai-quick-timeout">Timeout (seconds)</label>
                <input class="sd-input" id="ai-quick-timeout" type="number" min="10" max="600" placeholder="120" style="width:80px"/>
              </div>
            </div>
            <div class="sd-row" style="margin-top:6px">
              <div class="sd-field">
                <label class="sd-label" for="ai-quick-agent">Agent</label>
                <input class="sd-input" id="ai-quick-agent" placeholder="(Quick default)"/>
              </div>
            </div>
            <label for="ai-quick-private" style="display:flex;align-items:center;gap:6px;margin-top:6px;font-size:11px;cursor:pointer">
              <input type="checkbox" id="ai-quick-private"> Private mode when supported
            </label>
            <div style="margin-top:3px;font-size:10px;color:#6e7681;font-style:italic">Only changes how the Quick chat session runs. It does NOT affect internal Q&amp;A: your own typed questions (FAB / Just Me) always go to Quick when the Quick lane is enabled, whether this is on or off.</div>
            <div class="sd-row" style="margin-top:6px">
              <div class="sd-field">
                <label class="sd-label" for="ai-quick-verify">Verify answers</label>
                <select class="sd-input" id="ai-quick-verify" style="width:130px"><option value="off">Off</option><option value="important">Important</option><option value="everything">Everything</option></select>
                <span id="ai-verify-mode-note" style="margin-left:8px;font-size:10px;color:#d29922"></span>
              </div>
            </div>
            <div style="margin-top:3px;font-size:10px;color:#6e7681;font-style:italic">When Quick answers, extra Quick passes double-check the answer and fix it automatically. Adds 7-30 s per check. Off = nothing changes.</div>
            <div id="ai-verify-counts" style="margin-top:4px;font-size:11px;color:#8b949e"></div>
            <div id="ai-verify-log" style="margin-top:4px;font-size:10px;color:#6e7681;max-height:120px;overflow:auto"></div>
            <div class="sd-row" style="margin-top:6px">
              <div class="sd-field">
                <label class="sd-label" for="ai-quick-verify">Verify answers</label>
                <select class="sd-input" id="ai-quick-verify" style="width:130px"><option value="off">Off</option><option value="important">Important</option><option value="everything">Everything</option></select>
                <span id="ai-verify-mode-note" style="margin-left:8px;font-size:10px;color:#d29922"></span>
              </div>
            </div>
            <div style="margin-top:3px;font-size:10px;color:#6e7681;font-style:italic">When Quick answers, extra Quick passes double-check the answer and fix it automatically. Adds 7-30 s per check. Off = nothing changes.</div>
            <div id="ai-verify-counts" style="margin-top:4px;font-size:11px;color:#8b949e"></div>
            <div id="ai-verify-log" style="margin-top:4px;font-size:10px;color:#6e7681;max-height:120px;overflow:auto"></div>
            <div id="ai-quick-status" style="margin-top:6px;font-size:11px;min-height:14px;color:#8b949e"></div>
            <div class="sd-btn-row">
              <button class="sd-btn secondary" id="ai-quick-connect" style="font-size:11px">Connect Quick</button>
              <button class="sd-btn secondary" id="ai-quick-test" style="font-size:11px">Test Quick</button>
              <button class="sd-btn secondary" id="ai-quick-forget" style="font-size:11px">Forget</button>
            </div>
            <div style="margin-top:4px;font-size:10px;color:#6e7681;font-style:italic">Runs in a hidden signed-in window. Each request is a new Quick chat. Connect once: send any message in the window that opens.</div>
          </div>`;
}

export function applyChipStyles(doc, pref) {
  AI_PREF_MODES.forEach((m) => {
    const chip = doc && doc.getElementById(m.id);
    if (!chip) return;
    chip.style.borderColor = m.value === pref ? 'var(--acc)' : 'var(--bdr)';
    chip.style.background  = m.value === pref ? 'rgba(88,166,255,.08)' : '';
  });
}

// Same validation as src/config/perf-flags.js resolveAiAkiFlags.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const AKI_FORM_DEFAULTS = Object.freeze({
  enabled: true, allowUntrusted: false, profile: '', model: '', concurrency: 2, timeoutSec: 120,
});

function _name(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return NAME_RE.test(s) ? s : '';
}
function _intIn(v, lo, hi, dflt) {
  const n = typeof v === 'number' ? v : parseInt(v, 10);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : dflt;
}

function _normForm(f) {
  const o = f || {};
  return {
    enabled: o.enabled !== false,
    allowUntrusted: o.allowUntrusted === true,
    profile: _name(o.profile),
    model: _name(o.model),
    concurrency: _intIn(o.concurrency, 1, 4, AKI_FORM_DEFAULTS.concurrency),
    timeoutSec: _intIn(o.timeoutSec, 10, 600, AKI_FORM_DEFAULTS.timeoutSec),
  };
}

/** settings.getAll() result → Aki form values (seconds for the timeout). */
export function readAkiForm(settingsAll) {
  const ai = (settingsAll && typeof settingsAll.ai === 'object' && settingsAll.ai) || {};
  const a = (typeof ai.aki === 'object' && ai.aki) || {};
  const sec = typeof a.timeoutMs === 'number' ? Math.round(a.timeoutMs / 1000) : undefined;
  return _normForm({ ...a, timeoutSec: sec });
}

/** New settings.ai object: every existing ai key kept, ai.aki replaced from the form. */
export function mergeAiSettings(settingsAll, form) {
  const prev = (settingsAll && typeof settingsAll.ai === 'object' && settingsAll.ai) || {};
  const f = _normForm(form);
  return {
    ...prev,
    aki: {
      enabled: f.enabled,
      allowUntrusted: f.allowUntrusted,
      profile: f.profile,
      model: f.model,
      concurrency: f.concurrency,
      timeoutMs: f.timeoutSec * 1000,
    },
  };
}

// Same rules as src/config/perf-flags.js resolveAiQuickFlags (design 2.4).
const QUICK_FORM_DEFAULTS = Object.freeze({
  enabled: true, allowUntrusted: false, concurrency: 2, timeoutSec: 120, agentId: '', privateMode: true, verify: 'important',
});

const VERIFY_VALUES = Object.freeze(['off', 'important', 'everything']);
function _verifyVal(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return VERIFY_VALUES.includes(s) ? s : QUICK_FORM_DEFAULTS.verify;
}

function _normQuickForm(f) {
  const o = f || {};
  return {
    enabled: o.enabled !== false,
    allowUntrusted: o.allowUntrusted === true,
    concurrency: _intIn(o.concurrency, 1, 2, QUICK_FORM_DEFAULTS.concurrency),
    timeoutSec: _intIn(o.timeoutSec, 10, 600, QUICK_FORM_DEFAULTS.timeoutSec),
    agentId: _name(o.agentId),
    privateMode: o.privateMode !== false,
    verify: _verifyVal(o.verify),
  };
}

/** settings.getAll() result → Quick form values (seconds for the timeout). */
export function readQuickForm(settingsAll) {
  const ai = (settingsAll && typeof settingsAll.ai === 'object' && settingsAll.ai) || {};
  const q = (typeof ai.quick === 'object' && ai.quick) || {};
  const sec = typeof q.timeoutMs === 'number' ? Math.round(q.timeoutMs / 1000) : undefined;
  return _normQuickForm({ ...q, timeoutSec: sec });
}

/** New settings.ai object: ai.quick merged over the previous one, so chatUrl and other non-form keys survive. */
export function mergeQuickSettings(aiObj, form) {
  const prev = (aiObj && typeof aiObj.quick === 'object' && aiObj.quick) || {};
  const f = _normQuickForm(form);
  return { ...aiObj, quick: { ...prev, enabled: f.enabled, allowUntrusted: f.allowUntrusted,
    concurrency: f.concurrency, timeoutMs: f.timeoutSec * 1000, agentId: f.agentId, privateMode: f.privateMode, verify: f.verify } };
}

/** "effective: <mode> (env override)" when FLEET_AI_VERIFY differs from the saved value, else ''. */
export function verifyEnvLabel(savedMode, effectiveMode) {
  const s = _verifyVal(savedMode);
  const e = typeof effectiveMode === 'string' ? effectiveMode.trim().toLowerCase() : '';
  if (!VERIFY_VALUES.includes(e) || e === s) return '';
  return 'effective: ' + e + ' (env override)';
}

/** Counts line for the Quick settings panel from an ai:verify-log result. */
export function verifyCountsText(res, heldTicks) {
  if (!res || res.ok === false) return '';
  const t = (res.counts && res.counts.today) || {};
  let line = 'Today: ' + (t.checked | 0) + ' checked, ' + (t.corrected | 0) + ' corrected, ' + (t.unverified | 0) + ' unverified';
  const h = heldTicks | 0;
  if (h > 0) line += ' · carrier briefing held (' + h + ' ticks)';
  return line;
}

/** One short line per log entry (no answer text). */
export function verifyLogLines(res, max) {
  const list = res && Array.isArray(res.entries) ? res.entries.slice(0, max || 20) : [];
  return list.map((e) => {
    const when = typeof e.at === 'number' ? new Date(e.at).toLocaleTimeString() : '';
    const badge = e.badge === 'checked' ? '✓' : e.badge === 'corrected' ? '⚠ corrected' : '⚠ unverified';
    const why = e.reason && e.reason !== 'ok' ? ' (' + e.reason + ')' : '';
    return (when + ' ' + (e.kind || '') + ' ' + badge + why).trim();
  });
}

/** Picking an Aki mode ticks "Allow emails…"; other picks leave it as it was. */
export function allowUntrustedAfterPick(prevChecked, pref) {
  return modeIncludesAki(pref) ? true : !!prevChecked;
}
