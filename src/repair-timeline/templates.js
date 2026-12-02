'use strict';
/**
 * repair-timeline/templates.js — deterministic headline / context templates (design §7.2, §28.2).
 * Pure. Slots hold organisation or role labels, dates and values only: no personal names, no
 * dollar amounts. Headlines are clamped to 90 characters, context to 55 words. Dates are MM/DD;
 * a time appears only for minute-precision events (the renderer formats `at`).
 */

const TEMPLATE_V = 1;
const HEADLINE_MAX = 90;
const CONTEXT_WORDS = 55;

const KINDS = Object.freeze([
  'lifecycle_oos', 'lifecycle_active', 'lifecycle_blip', 'wr_opened', 'vendor_assigned', 'wo_status',
  'tow_requested', 'tow_in_progress', 'tow_completed', 'left_yard', 'arrived_dealer', 'left_dealer', 'back_at_yard',
  'stage_changed', 'system_status', 'diagnosis', 'estimate_submitted', 'estimate_approved', 'estimate_rejected',
  'parts_ordered', 'parts_eta', 'parts_backorder', 'parts_shipped', 'parts_arrived', 'parts_eta_missed',
  'etr_provided', 'etr_revised', 'etr_missed', 'etr_conflict', 'dealer_replied', 'dealer_commitment', 'commitment_missed',
  'our_note', 'question_answered', 'followup_sent', 'call_attempt', 'relay_update_posted',
  'repair_complete', 'completion_conflict', 'manual', 'email', 'wr_context', 'wr_handoff',
]);
// Journey handoff link basis (autopilot wr-kind linkOf) -> reader wording.
const HANDOFF_BASIS = Object.freeze({ copied_from: 'copied from', fault_overlap: 'same fault area', none: 'no link' });

// fu-ledger.parseOurText ask keys -> what the follow-up asked for (§28.2).
const ASK_LABELS = Object.freeze({
  ETR: 'ETR', CONFIRM_ETR: 'ETR', ETR_CONFIRM: 'ETR confirmation', ON_TRACK: 'on-track check', REVISED_ETR: 'revised ETR',
  DELAY_REASON: 'delay reason', CURRENT_STATUS: 'current status', CONFIRM_STAGE: 'repair status', CONFIRM_PARTS: 'parts status',
  DIAGNOSIS: 'diagnosis', ESTIMATE_ETA: 'estimate ETA', REPAIR_START: 'repair start date', PART_NUMBERS: 'part numbers',
  PARTS_ETA: 'parts ETA', ORDER_NUMBER: 'order number', PM_DOT: 'PM/DOT inspection', PHOTOS: 'photos', APPROVAL: 'approval',
});
const CALL_OUTCOMES = Object.freeze({
  'no-answer': 'no answer', hold: 'no answer after hold', voicemail: 'voicemail', closed: 'dealer closed', spoke: 'spoke with dealer',
});
const STAGE_LABELS = Object.freeze({ arrival: 'Arrival', diagnosis: 'Diagnosis', approval: 'Approval', repair: 'Repair', ready: 'Ready' });

function _s(v) { return v == null ? '' : String(v); }
function _one(s) { return _s(s).replace(/\s+/g, ' ').trim(); }
function clampHeadline(s, max) {
  const t = _one(s);
  const m = max || HEADLINE_MAX;
  return t.length > m ? t.slice(0, m - 1).trimEnd() + '\u2026' : t;
}
function clampWords(s, n) {
  const words = _one(s).split(' ').filter(Boolean);
  const max = n || CONTEXT_WORDS;
  return words.length > max ? words.slice(0, max).join(' ') + '\u2026' : words.join(' ');
}
function _pad(n) { return String(n).padStart(2, '0'); }
/** md(ms | 'YYYY-MM-DD') -> 'MM/DD' in local time ('' when not a date). */
function md(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v.slice(5, 7) + '/' + v.slice(8, 10);
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  return _pad(d.getMonth() + 1) + '/' + _pad(d.getDate());
}
function joinList(items) {
  const a = items.filter(Boolean);
  if (a.length <= 1) return a.join('');
  return a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
}
/** askLabels(keys) -> unique human labels, in key order. */
function askLabels(keys) {
  const out = [];
  for (const k of Array.isArray(keys) ? keys : []) {
    const l = ASK_LABELS[k] || _s(k).toLowerCase().replace(/_/g, ' ');
    if (l && !out.includes(l)) out.push(l);
  }
  return out;
}
function stageLabel(stage, detail) {
  const s = STAGE_LABELS[_s(stage).toLowerCase()] || _one(stage);
  const d = _one(detail);
  return d ? s + ' \u00b7 ' + d : s;
}
function callOutcome(v) { return CALL_OUTCOMES[_s(v).toLowerCase()] || (_one(v).replace(/-/g, ' ') || 'no answer'); }
function _opt(prefix, v) { return v ? prefix + v : ''; }

/**
 * render(kind, slots) -> { headline, context }. Every slot is optional; a missing value is left
 * out of the sentence rather than guessed.
 */
function render(kind, slots) {
  const x = slots || {};
  const party = _one(x.party) || 'Dealer';
  const sp = x.span || null;
  let h = '';
  let c = '';
  switch (kind) {
    case 'wr_opened':
      h = 'Work request opened' + _opt(' \u00b7 ', _one(x.vendor));
      c = (x.complaint ? clampWords(x.complaint, 20).replace(/[.\u2026]*$/, '') + '.' : '') + (x.towTo ? ' Tow to ' + x.towTo + ' requested.' : '');
      break;
    case 'vendor_assigned': h = 'Assigned to ' + (_one(x.vendor) || 'vendor'); break;
    case 'wo_status': h = 'Work order ' + (_one(x.old) || 'Unknown') + ' \u2192 ' + (_one(x.new) || 'Unknown'); break;
    case 'tow_requested':
      h = 'Tow requested' + _opt(' \u00b7 unit ready for tow pickup at ', _one(x.yard));
      c = (x.notDrivable ? 'Not drivable.' : '') + (x.towCo ? ' Asked ' + (x.uptimeParty || 'Uptime Center') + ' to assign to ' + x.towCo + '.' : '');
      break;
    case 'tow_in_progress':
      h = 'Tow to dealer in process';
      c = x.returnTowRule ? 'Return tow must not be set up without confirmation.' : '';
      break;
    case 'tow_completed': h = 'Tow completed' + _opt(' \u00b7 arrived at ', _one(x.dealer)); break;
    case 'left_yard': h = 'Left yard (tow in progress)'; c = x.fix ? 'Position from ' + x.fix + '.' : ''; break;
    case 'arrived_dealer': h = 'Arrived at dealer' + _opt(' ', _one(x.dealer)) + _opt(', ', _one(x.city)); c = x.fix ? 'Position from ' + x.fix + '.' : ''; break;
    case 'left_dealer': h = 'Left dealer'; c = x.fix ? 'Position from ' + x.fix + '.' : ''; break;
    case 'back_at_yard': h = 'Back at yard' + _opt(' ', _one(x.site)); c = x.fix ? 'Position from ' + x.fix + '.' : ''; break;
    case 'stage_changed': h = 'Stage: ' + stageLabel(x.stage, x.detail); break;
    case 'system_status': h = _one(x.text) || 'Status updated'; break;
    case 'diagnosis': h = 'Diagnosis received' + _opt(' \u00b7 ', _one(x.component)); c = x.sentence ? clampWords(x.sentence, 30) : ''; break;
    case 'estimate_submitted': h = 'Estimate' + _opt(' ', _one(x.version)) + ' submitted \u00b7 approval needed'; break;
    case 'estimate_approved': h = 'Estimate approved' + _opt(' ', _one(x.version)); c = 'Dealer can proceed with the repair.'; break;
    case 'estimate_rejected': h = 'Estimate returned' + _opt(' \u00b7 ', _one(x.reason)); break;
    case 'parts_ordered': h = 'Part ordered' + _opt(' \u00b7 ETA ', md(x.eta)); c = x.part ? x.part + ' ordered' + (x.vor ? ' VOR' : '') + '. Repair waits on arrival.' : ''; break;
    case 'parts_eta':
      h = 'Parts ETA ' + (md(x.eta) || 'Unknown') + (sp && sp.count > 1 ? ' \u00b7 since ' + md(sp.since) + ' \u00b7 last confirmed ' + md(sp.lastConfirmedAt) + ' (' + sp.count + ' confirmations)' : '');
      c = x.prev ? 'Previous ETA ' + md(x.prev) + '.' : '';
      break;
    case 'parts_backorder':
      h = 'Parts backordered' + (sp ? ' \u00b7 since ' + md(sp.since) + ' \u00b7 last confirmed ' + md(sp.lastConfirmedAt) + ' (' + sp.count + ' confirmation' + (sp.count === 1 ? '' : 's') + ')' : '');
      c = (x.part ? x.part + ' on backorder.' : '') + (x.noEta ? ' No ship date.' : '');
      break;
    case 'parts_shipped': h = 'Parts shipped' + (x.tracking ? ' \u00b7 tracking received' : ''); break;
    case 'parts_arrived': h = 'Parts arrived'; c = x.backorderSince ? 'Ends the backorder since ' + md(x.backorderSince) + '.' : ''; break;
    case 'parts_eta_missed': h = 'Parts ETA ' + md(x.eta) + ' missed'; c = x.eta ? 'No arrival recorded by ' + md(x.dayAfter) + '.' : ''; break;
    case 'etr_provided': h = 'ETR ' + (md(x.etr) || 'Unknown') + ' provided'; break;
    case 'etr_revised': h = 'ETR revised \u2192 ' + (md(x.etr) || 'Unknown'); c = x.prev ? 'Previous target ' + md(x.prev) + '.' : ''; break;
    case 'etr_missed': h = 'ETR ' + md(x.etr) + ' missed'; c = 'No completion recorded' + (x.noRevision ? '; no revised date' : '') + '.'; break;
    case 'etr_conflict': h = 'ETR sources disagree'; c = _one(x.srcA) + ' ' + md(x.dateA) + ' vs ' + _one(x.srcB) + ' ' + md(x.dateB) + '.'; break;
    case 'dealer_replied': h = party + ' replied' + _opt(' \u00b7 ', _one(x.topic)); c = x.text ? clampWords(x.text, 40) : ''; break;
    case 'dealer_commitment':
      h = x.reported ? party + ' asked us to check back ' + md(x.due) : party + ' will update by ' + md(x.due);
      break;
    case 'commitment_missed': h = 'Promised update ' + md(x.due) + ' not received'; break;
    case 'our_note': h = 'Note sent to dealer' + _opt(' (', _one(x.channel)) + (x.channel ? ')' : ''); c = x.ask ? clampWords(x.ask, 20) : ''; break;
    case 'question_answered': h = "We answered the dealer's " + md(x.askedAt) + ' question'; break;
    case 'followup_sent': {
      const labels = joinList(askLabels(x.asks));
      h = 'Follow-up sent' + (labels ? ' \u00b7 asked for ' + labels : '');
      break;
    }
    case 'call_attempt': h = 'Call attempt \u00b7 ' + callOutcome(x.outcome); break;
    case 'relay_update_posted':
      h = 'Relay updates posted' + (sp ? ' \u00b7 ' + sp.count + ' \u00b7 last ' + md(sp.lastConfirmedAt) : '');
      break;
    case 'repair_complete': h = 'Repair complete per ' + party; c = x.location ? 'Unit ' + x.location + '.' : ''; break;
    case 'completion_conflict':
      h = (_one(x.who) || 'Note') + ' says repaired \u00b7 evidence shows ' + (_one(x.fact) || 'no dealer arrival');
      c = Array.isArray(x.contradictions) && x.contradictions.length ? x.contradictions.slice(0, 2).join('; ') + '.' : '';
      break;
    case 'lifecycle_oos': h = 'Out of service' + _opt(' \u00b7 ', _one(x.reason)); break;
    case 'lifecycle_active': h = 'Returned to service'; c = Number.isFinite(x.days) ? 'Down ' + x.days + ' days.' : ''; break;
    case 'lifecycle_blip': h = 'Briefly marked Active'; break;
    // Repair journey context (autopilot defects item 10): a retired WR of this downtime and a tracking handoff.
    case 'wr_context':
      h = (_one(x.vendor) || 'Vendor') + ' WR' + _opt(' ', clampHeadline(x.title, 40)) + ' ' + (x.outcome === 'cancelled' ? 'cancelled' : 'completed') + _opt(' ', md(x.doneAt));
      c = _one(x.highlight);
      break;
    case 'wr_handoff':
      h = 'Tracking moved ' + (_one(x.fromVendor) || 'prior WR') + ' \u2192 ' + (_one(x.toVendor) || 'new WR')
        + ' (' + (HANDOFF_BASIS[_s(x.basis)] || HANDOFF_BASIS.none) + ')';
      break;
    case 'manual':
    case 'email':
      return { headline: clampHeadline(x.text, 300), context: '' };
    default: h = _one(x.text) || kind;
  }
  return { headline: clampHeadline(h), context: clampWords(c) };
}

module.exports = {
  TEMPLATE_V, HEADLINE_MAX, CONTEXT_WORDS, KINDS, ASK_LABELS, HANDOFF_BASIS, render, md, askLabels, joinList, stageLabel,
  clampHeadline, clampWords, callOutcome,
};
