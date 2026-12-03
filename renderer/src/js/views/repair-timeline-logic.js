// renderer/src/js/views/repair-timeline-logic.js — pure helpers for the Unit Detail Repair Timeline
// (design §4, §5, §15.2-§15.6, §28.4, §28.5). No DOM access and no IPC: every function takes data and
// returns strings, so the Unit Detail pane and the tests share one copy.
//
// Imports only the redaction twin and the safe-link checks (MF-8). Every displayed text goes through
// redactForSharing + esc; the raw stored line is kept only in the data-entry attribute of manual /
// email / legacy items, because the legacy hide / edit IPC (src/ipc/notes.js) matches on it.
import { redactForSharing } from '../util/redact.js';
import { isSafeIdLinkUrl, isSafeHistoryUrl } from './id-links.js';

function _s(v) { return v == null ? '' : String(v); }
export function esc(s) { return _s(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
// Intra-word hyphens before a lowercase letter ("Follow-up", "check-in") are shielded from the
// "Name - text" header rule of redactForSharing, which would otherwise strip "Follow-" from a
// headline that starts with it. Spaced " - " name headers are still redacted.
const _HY = '\u2011';
function _r(s) {
  return redactForSharing(_s(s).replace(/([A-Za-z])-(?=[a-z])/g, '$1' + _HY)).split(_HY).join('-');
}

// ── Reason / Work Done (design §4) ──────────────────────────────────────────
// AAP failure-cause / correction category codes are not a reason.
export const CAUSE_ENUM_RE = /^(damage|breakdown|accessories|wear(?:\s*(?:and|&)\s*tear)?|normal wear|misuse|abuse|other|unknown|none|n\/?a|preventive|pm)$/i;
export const WORK_ENUM_RE = /^(replace(?:d)?(?:\s+with\s+(?:new|used))?|repair(?:ed)?|adjust(?:ed)?|inspect(?:ed)?|clean(?:ed)?|recharge(?:d)?|test(?:ed)?|reset|other|none|n\/?a)$/i;
// §4 step 1b (AAP suggestedItems[].reasonForRepair) is built only when the shadow probe finds free
// text. FEAT-003 probe-result.md found none, so the step is off and aap_api_mapper.js is unchanged.
export const REASON_FOR_REPAIR_STEP = false;

/** cleanCodes(text, enumRe) -> the non-enum tokens of a ';'-joined AAP code list ('L1: ' prefixes stripped). */
export function cleanCodes(text, enumRe) {
  const out = [];
  const seen = new Set();
  for (const part of _s(text).split(';')) {
    const t = part.replace(/^\s*L\d+\s*:\s*/i, '').replace(/\s+/g, ' ').trim();
    if (!t || enumRe.test(t)) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

function _firstSentence(t) {
  const s = _s(t).split('TIMELINE:')[0].split(/\\n|\n/)[0].trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(s);
  return (m ? m[1] : s).trim();
}
function _clip(s, n) { s = _s(s); return s.length > n ? s.slice(0, n - 1).trimEnd() + '\u2026' : s; }

/**
 * reasonOf(unit, rt, opts) -> { text, label } — first usable value of design §4:
 * vendor cause → (work request reason, step 1b) → dealer diagnosis (rt.reason) → WR complaint →
 * summary → category → 'Unknown' (label '').
 */
export function reasonOf(unit, rt, opts) {
  const u = unit || {};
  const o = opts || {};
  const step1b = o.reasonForRepairStep != null ? !!o.reasonForRepairStep : REASON_FOR_REPAIR_STEP;
  const vendor = cleanCodes(u.cause, CAUSE_ENUM_RE);
  if (vendor.length) return { text: vendor.join('; '), label: 'vendor' };
  if (step1b) {
    const wrr = cleanCodes(u.reasonForRepair, CAUSE_ENUM_RE);
    if (wrr.length) return { text: wrr.join('; '), label: 'work request reason' };
  }
  const diag = rt && typeof rt.reason === 'string' ? rt.reason.trim() : '';
  if (diag) return { text: diag, label: 'dealer' };
  const complaint = _s(u.issueDetails).replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim();
  if (complaint.length >= 8 && complaint.split(' ').filter((w) => /[a-z0-9]/i.test(w)).length >= 3) {
    return { text: _clip(complaint, 160), label: 'work request' };
  }
  const comp = _s(u.savedPrimaryComponent).trim();
  const sent = _firstSentence(u.issueSummary);
  if (comp || sent) {
    const parts = [];
    if (comp && !(sent && sent.toLowerCase().includes(comp.toLowerCase()))) parts.push(comp);
    if (sent) parts.push(sent);
    return { text: _clip(parts.join(' \u00b7 '), 160), label: 'summary' };
  }
  const cat = _s(u.level2 || u.level1).trim();
  if (cat) return { text: cat, label: 'category' };
  return { text: 'Unknown', label: '' };
}

/** workDoneOf(unit) -> the correction text without AAP correction codes, or '' (Work Done omitted). */
export function workDoneOf(unit) {
  return cleanCodes(unit && unit.correction, WORK_ENUM_RE).join('; ');
}

// ── Short party names (§28.5; twin of src/repair-timeline/sources.js shortParty) ──
export function shortParty(name) {
  const one = _s(name).trim();
  if (!one) return '';
  const s = one.replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/,\s*[A-Z]{2}\s*$/, '')
    .replace(/\s+[A-Z]{2}\s*$/, '')
    .replace(/\b(?:Truck|Trucks)\s+(?:Centers?|Center|Sales(?:\s*(?:&|and)\s*Service)?|Sales|Service)\b/gi, '')
    .replace(/\b(?:Inc|LLC|Co)\.?\b/g, '')
    .replace(/\b([A-Z])\s*&\s*([A-Z])\b/g, '$1&$2')
    .replace(/\s*[\u2013\u2014-]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s || one;
}

// ── Status (design §5) ───────────────────────────────────────────────────────
const LOC_LABELS = { AT_YARD: 'at yard', AT_DEALER: 'at dealer', IN_TRANSIT: 'in transit', ELSEWHERE: 'elsewhere', UNKNOWN: 'Unknown' };
const NOTES_STALE_MS = 6 * 3600 * 1000;

function _md(ms) { const d = new Date(ms); return String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0'); }
function _time(ms) { return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); }
function _age(ms) {
  const h = Math.floor(ms / 3600000);
  return h >= 48 ? Math.floor(h / 24) + ' d' : h + ' h';
}
// "Waiting on: X · We owe: Y" -> bold labels, the We owe part highlighted when something is open.
function _labeled(line, oweOpen) {
  const parts = _s(line).split(' \u00b7 ');
  return parts.map((p) => {
    const m = /^([A-Za-z ]{2,20}):\s*(.*)$/.exec(p);
    if (!m) return esc(_r(p));
    const owe = /^we owe$/i.test(m[1]) && oweOpen;
    return '<b>' + esc(m[1]) + ':</b> ' + (owe ? '<span class="dp-st-owe">' + esc(_r(m[2])) + '</span>' : esc(_r(m[2])));
  }).join(' \u00b7 ');
}

// Same wording and classes as views/verify-badge.js (this file may import only redact.js and id-links.js).
const _VERIFY_BADGE = Object.freeze({
  checked: { text: '\u2713 checked', cls: 'ap-badge ap-badge--ok' },
  corrected: { text: '\u26A0 corrected', cls: 'ap-badge ap-badge--warn' },
  unverified: { text: '\u26A0 unverified', cls: 'ap-badge ap-badge--mute' },
});
/** statusBlockHtml(rt, opts) -> the Status entry (or '' when the payload has no status). */
export function statusBlockHtml(rt, opts) {
  const st = rt && rt.status;
  if (!st || !rt.episode) return '';
  const now = opts && Number.isFinite(opts.now) ? opts.now : Date.now();
  const top = esc(_r(st.topLine || 'Unknown')).replace(/(ETR \d{2}\/\d{2} missed)/, '<span class="dp-st-bad">$1</span>');
  // Quick verify badge (only present when the AI summary was verified).
  const _vb = st.situation && st.situation.verify ? _VERIFY_BADGE[st.situation.verify.badge] : null;
  const sit = st.situation && st.situation.text ? '<div class="dp-st-sit">' + esc(_r(st.situation.text)) + (_vb ? ' <span class="' + _vb.cls + '">' + _vb.text + '</span>' : '') + '</div>' : '';
  const weOwe = Array.isArray(st.weOwe) ? st.weOwe : [];
  const lines = st.lines || {};
  const correct = weOwe.some((w) => w && w.key === 'correct');
  const header = lines.header || [lines.waiting, lines.weOwe].filter(Boolean).join(' \u00b7 ');
  const btn = correct ? '<button type="button" class="dp-btn-mini dp-rt-draft-correction" data-rt-draft-correction="1" title="Open the Add Relay Comment modal (internal) with a correction draft; you review and post it">Draft correction</button>' : '';
  let loc = 'Location: Unknown (no fresh fix)';
  if (st.location && st.location.cls) {
    const lbl = LOC_LABELS[st.location.cls] || 'Unknown';
    const src = [st.location.source, Number.isFinite(st.location.fixAt) ? _md(st.location.fixAt) + ' ' + _time(st.location.fixAt) : ''].filter(Boolean).join(' ');
    loc = 'Location: ' + lbl + (src ? ' (' + src + ')' : '');
  }
  const fresh = Number.isFinite(st.notesReadAt) && now - st.notesReadAt > NOTES_STALE_MS ? ' \u00b7 \u26a0 dealer notes last read ' + _age(now - st.notesReadAt) + ' ago' : '';
  const upd = Number.isFinite(st.updatedAt) ? ' \u00b7 Updated ' + _time(st.updatedAt) : '';
  return '<div class="dp-wo-cause dp-wo-status"><span class="dp-wo-cause__label">Status:</span><div class="dp-st">' +
    '<div class="dp-st-top">' + top + '</div>' + sit +
    '<div class="dp-st-line"><b>Next:</b> ' + esc(_r(st.next || 'Unknown')) + '</div>' +
    (header ? '<div class="dp-st-line">' + _labeled(header, weOwe.length > 0) + btn + '</div>' : '') +
    (lines.lastOurs ? '<div class="dp-st-line">' + _labeled(lines.lastOurs, false) + '</div>' : '') +
    '<div class="dp-st-muted">' + esc(loc + fresh + upd) + '</div>' +
  '</div></div>';
}

/** causeBlockHtml(unit, rt) -> one .dp-wo-cause-block node: Reason → Status → Work Done (D1). */
export function causeBlockHtml(unit, rt, opts) {
  const r = reasonOf(unit, rt, opts);
  const wd = workDoneOf(unit);
  return '<div class="dp-wo-cause-block">' +
    '<div class="dp-wo-cause dp-wo-reason"><span class="dp-wo-cause__label">Reason:</span> ' + esc(_r(r.text)) +
      (r.label ? ' <span class="dp-rt-src">(' + esc(r.label) + ')</span>' : '') + '</div>' +
    statusBlockHtml(rt, opts) +
    (wd ? '<div class="dp-wo-cause"><span class="dp-wo-cause__label">Work Done:</span> ' + esc(_r(wd)) + '</div>' : '') +
  '</div>';
}

// The WR card's AI repair-status pill (unit.savedRepairStatus) must not claim completion while the
// shared completion rule says the repair is not complete (tow pending or no credible completion):
// the structured status of the open episode has completion null.
export const COMPLETION_TAG_RE = /ready\s+for\s+pick\s*-?\s*up|\brepairs?\s+complete|\bcompleted?\b|\brepaired\b|\basset\s+(?:is\s+)?ready\b/i;
export function aiStatusTagHidden(text, rt) {
  const st = rt && rt.episode && rt.status;
  return !!(st && st.completion == null && COMPLETION_TAG_RE.test(_s(text)));
}

// ── Events (design §15.2) ────────────────────────────────────────────────────
const CLASS_KEYS = { 'Confirmed': 'confirmed', 'Completed action': 'action', 'Reported': 'reported', 'Inferred': 'inferred',
  'Calculated': 'calculated', 'Conflicting': 'conflicting', 'Manual': 'manual', 'Proposed': 'inferred' };
export function classKey(ev) { return CLASS_KEYS[ev && ev.verification] || (ev && (ev.source === 'manual') ? 'manual' : 'reported'); }

/** whenText(ms, precision) -> 'Nov 29 · 3:43 PM' (minute precision) or 'Nov 29' (date only). */
export function whenText(ms, precision) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const day = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return precision === 'minute' ? day + ' \u00b7 ' + _time(ms) : day;
}
// A span sorts by its last confirmation (D3), so it shows that date; its start is in the headline / details.
function _whenOf(e) {
  if (e.span && Number.isFinite(e.span.lastConfirmedAt) && !Number.isFinite(e.span.endedAt)) return whenText(e.span.lastConfirmedAt, 'date');
  return whenText(e.at, e.atPrecision);
}
const _isEntryKind = (ev) => ev && (ev.source === 'manual' || ev.source === 'email') && typeof ev.entry === 'string' && ev.entry;
const ACTIONS = '<button class="dp-tl3-edit-btn" title="Edit">\u270f</button><button class="dp-tl3-hide-btn" title="Hide">\u2715</button>';

/** metaHtml(ev) -> 'Decisiv · Reported · Waiting on M&K Dunmore' (+ Our action / span tags). */
function metaHtml(ev) {
  const k = classKey(ev);
  const parts = [esc(_r(ev.sourceLabel || ev.source || ''))];
  if (k !== 'manual') {
    parts.push('<span class="cls cls--' + k + '">' + esc(ev.verification || '') + '</span>' +
      (ev.actorSide === 'ours' ? '<span class="tag-ours">Our action</span>' : '') +
      (ev.span ? '<span class="tag-span">span</span>' : ''));
  }
  const owner = shortParty(ev.ownerLabel);
  if (owner && k !== 'manual') parts.push('<span class="own">Waiting on ' + esc(_r(owner)) + '</span>');
  return parts.filter(Boolean).join(' \u00b7 ');
}

/** expandedHtml(ev, opts) -> the details rows (source, evidence text, values, span confirmations, refs). */
export function expandedHtml(ev, opts) {
  const e = ev || {};
  const o = opts || {};
  const row = (k, v) => (v ? '<div><span class="k">' + esc(k) + '</span>' + v + '</div>' : '');
  const ev2 = e.evidence || {};
  let html = row('Source', esc(_r(e.sourceLabel || e.source || '')) + (e.verification ? ' \u00b7 ' + esc(e.verification) : ''));
  html += row('When', esc(Number.isFinite(e.at) ? new Date(e.at).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + (e.atPrecision === 'minute' ? '' : ' (date only)') : ''));
  if (e.originalHeadline) html += row('Original', esc(_r(e.originalHeadline)));
  if (e.prevValue != null || e.newValue != null) html += row('Previous \u2192 new', esc(_r(_s(e.prevValue) + ' \u2192 ' + _s(e.newValue))));
  if (ev2.text) html += row('Text', '<q>' + esc(_r(ev2.text)) + '</q>');
  if (e.context) html += row('Context', esc(_r(e.context)));
  if (Array.isArray(ev2.reasons) && ev2.reasons.length) html += row('Why', esc(ev2.reasons.join(', ')));
  if (e.span) {
    const sp = e.span;
    html += row('Span', esc((Number.isFinite(sp.since) ? 'since ' + _md(sp.since) : '') + (Number.isFinite(sp.lastConfirmedAt) ? ' \u00b7 last confirmed ' + _md(sp.lastConfirmedAt) : '') +
      (sp.count ? ' (' + sp.count + ')' : '') + (Number.isFinite(sp.endedAt) ? ' \u00b7 ended ' + _md(sp.endedAt) : '')));
    const conf = Array.isArray(sp.confirmations) ? sp.confirmations.filter((c) => c && Number.isFinite(c.at)) : [];
    if (conf.length) html += row('Confirmations', esc(conf.slice(-12).map((c) => _md(c.at)).join(', ') + (conf.length > 12 ? ' (+' + (conf.length - 12) + ' earlier)' : '')));
  }
  const conf2 = Array.isArray(ev2.confirmations) ? ev2.confirmations.filter((c) => c && Number.isFinite(c.at)) : [];
  if (!e.span && conf2.length) html += row('Confirmations', esc(conf2.map((c) => _md(c.at)).join(', ')));
  const refs = (Array.isArray(o.refs) ? o.refs : []).map((r) => {
    if (!r || !r.label) return '';
    const url = _s(r.url);
    if (url && (isSafeIdLinkUrl(url) || isSafeHistoryUrl(url))) {
      return '<span class="dp-rt-ref" role="link" tabindex="0" data-id-link="' + esc(url) + '">' + esc(r.label) + '</span>';
    }
    return esc(r.label);
  }).filter(Boolean);
  if (refs.length) html += row('Refs', refs.join(' \u00b7 '));
  return html;
}

/**
 * eventItemHtml(ev, opts) -> one compact event (§15.2). data-entry (raw stored line) only on manual /
 * email events; readOnly events (closed episode, History view; MF-12) have no ✏ / ✕.
 */
export function eventItemHtml(ev, opts) {
  const e = ev || {};
  const o = opts || {};
  const readOnly = !!(o.readOnly || e.readOnly);
  const k = classKey(e);
  const entry = _isEntryKind(e) ? ' data-entry="' + encodeURIComponent(e.entry) + '"' : '';
  const id = e.id ? ' data-ev="' + esc(e.id) + '"' : '';
  const local = o.local ? ' data-rt-local="1"' : '';
  return '<div class="dp-tl3-item dp-rt-ev dp-rt-ev--' + k + '"' + id + entry + local + '>' +
    '<div class="dp-rt-ev__when">' + esc(_whenOf(e)) + '</div>' +
    '<div class="dp-rt-ev__head">' + esc(_r(e.headline || '')) + '</div>' +
    (e.context ? '<div class="dp-rt-ev__ctx">' + esc(_r(e.context)) + '</div>' : '') +
    '<div class="dp-rt-ev__meta">' + metaHtml(e) + '</div>' +
    '<span class="dp-tl3-actions"><button class="dp-rt-details-btn" title="Details">details \u25be</button>' + (readOnly ? '' : ACTIONS) + '</span>' +
    '<div class="dp-rt-ev__more" hidden>' + expandedHtml(e, o) + '</div>' +
  '</div>';
}

/** eventListHtml(events, opts) -> the items, in the given (newest-first) order. */
export function eventListHtml(events, opts) {
  return (Array.isArray(events) ? events : []).map((e) => eventItemHtml(e, opts)).join('');
}

// ── Legacy lines (design §15.3 / §15.6) ──────────────────────────────────────
const LEGACY_RE = /^(\d{2}\/\d{2})\s*[-\u2013]\s*(.+)$/;
/** parseLegacyLine(line) -> { md, text } or null. */
export function parseLegacyLine(line) {
  const m = LEGACY_RE.exec(_s(line).trim());
  return m ? { md: m[1], text: m[2] } : null;
}

function _legacyItem(raw, opts) {
  const o = opts || {};
  const disp = _r(raw).trim();
  const m = parseLegacyLine(disp);
  if (o.archived) {
    return '<div class="dp-tl3-item dp-rt-ev dp-rt-ev--archived">' +
      '<div class="dp-rt-ev__when">' + esc(m ? m.md : '') + '</div>' +
      '<div class="dp-rt-ev__head">' + esc(m ? m.text : disp) + '</div>' +
      '<div class="dp-rt-ev__meta">Orcha (archived)</div></div>';
  }
  const acts = o.readOnly ? '' : '<span class="dp-tl3-actions">' + ACTIONS + '</span>';
  const de = ' data-entry="' + encodeURIComponent(raw) + '"';
  if (m) {
    return '<div class="dp-tl3-item dp-tl3-dot--ai"' + de + '>' +
      '<span class="dp-tl3-date">' + esc(m.md) + '</span>' +
      '<span class="dp-tl3-dash"> \u2014 </span>' +
      '<span class="dp-tl3-text">' + esc(m.text) + '</span>' + acts + '</div>';
  }
  return '<div class="dp-tl3-item dp-tl3-dot--ai"' + de + '><span class="dp-tl3-text">' + esc(disp) + '</span>' + acts + '</div>';
}

/** legacyLinesOf(text) -> the raw lines the legacy list shows (only the length and '[no update logged]' filters). */
export function legacyLinesOf(text) {
  return _s(text).split('\n').map((l) => l.trim()).filter((t) => t.length > 5 && !t.toLowerCase().includes('[no update logged]'));
}

/**
 * legacyItemsHtml(text, opts) -> { html, count } — the single legacy item builder for the first render
 * and the live push: redacted display text, raw line in data-entry.
 */
export function legacyItemsHtml(text, opts) {
  const lines = legacyLinesOf(text);
  return { html: lines.map((l) => _legacyItem(l, opts)).join(''), count: lines.length };
}

/** legacyGroupHtml(lines) -> collapsed "Earlier Orcha notes (N)" group (D2) from payload.legacyLines. */
export function legacyGroupHtml(lines, opts) {
  const list = (Array.isArray(lines) ? lines : []).filter((l) => l && (l.raw || l.text));
  const open = opts && opts.open ? ' open' : '';
  return '<details class="dp-rt-legacy"' + open + (list.length ? '' : ' hidden') + '><summary>Earlier Orcha notes (' + list.length + ')</summary>' +
    list.map((l) => _legacyItem(_s(l.raw || ((l.md ? l.md + ' - ' : '') + l.text)), opts)).join('') + '</details>';
}

/** moreButtonHtml(loaded, total, max) -> the Show more button (hidden when nothing is left; ≤ 200 in the DOM). */
export function moreButtonHtml(loaded, total, max) {
  const cap = Number.isFinite(max) ? max : 200;
  const left = Math.max(0, (total || 0) - (loaded || 0));
  if (!left) return '<button type="button" class="dp-rt-more" hidden></button>';
  if (loaded >= cap) return '<button type="button" class="dp-rt-more" disabled data-rt-cap="1">Open History for older entries</button>';
  return '<button type="button" class="dp-rt-more">Show more (' + left + ')</button>';
}

/** correctionDraftText(unit) -> the D12 internal correction comment. */
export function correctionDraftText(unit) {
  const u = unit || {};
  const yard = _s(u.geofence || u.domicileSite || u.domicile).trim() || 'the yard';
  const dealer = shortParty(u.dealerName) || 'the dealer';
  return 'Correction: unit ' + _s(u.equipmentId) + ' has not been repaired. It is still at ' + yard + ' awaiting tow to ' + dealer + ' (no dealer check-in recorded).';
}
