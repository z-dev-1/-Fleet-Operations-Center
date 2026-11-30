'use strict';
/**
 * repair-timeline/owner.js — Waiting on, We owe and Last by us (design §10, D25, tow owner rule, MF-1). Pure.
 *
 * Waiting on = Amazon only while a BLOCKING We owe item is open (answer to a question, estimate
 * approval, verify and flip to Active). "correct AAP status" is housekeeping: it shows under We owe
 * and never changes Waiting on, so the real blocker stays visible. Otherwise Waiting on is the
 * owner of the newest owner-setting event, since the earliest event of that unbroken run.
 */

const { md } = require('./templates');

const NON_OWNER_KINDS = new Set(['relay_update_posted', 'wo_status', 'lifecycle_blip']);
const PARTY = Object.freeze({
  parts_supplier: 'Parts supplier', oem_uptime: 'Uptime Center', amazon: 'Amazon', carrier: 'Carrier', unknown: 'Unknown',
});
const CHANNEL_LABELS = Object.freeze({
  decisiv: 'Decisiv', relay: 'Relay', relay_reported: 'Relay', dtna: 'DTNA', aap: 'AAP', manual: 'Manual', email: 'Email',
  calc: 'Fleet Ops', location: 'Location',
});

function _s(v) { return v == null ? '' : String(v); }
function _t(e) { return Number.isFinite(e.sortAt) ? e.sortAt : e.at; }

/** ownerLabel(owner, ev, names) -> display label (organisation or role, never a person). */
function ownerLabel(owner, ev, names) {
  const n = names || {};
  const slots = (ev && (ev.slots || (ev.evidence && ev.evidence.slots))) || {};
  if (owner === 'dealer') return n.dealer || 'Dealer';
  if (owner === 'vendor') return n.vendor || 'Vendor';
  if (owner === 'tow') return slots.towCo || 'Tow provider';
  if (owner === 'oem_uptime') return 'Uptime Center' + (slots.ownerSub ? ' (' + slots.ownerSub + ')' : '');
  return PARTY[owner] || '';
}
function channelOf(ev) {
  const ch = ev && ev.evidence && ev.evidence.channel;
  return CHANNEL_LABELS[ch] || CHANNEL_LABELS[ev && ev.source] || '';
}

/**
 * weOwe(events, ctx) -> { open: [{ key, text, at, blocking, ref }], answered: [{ askedAt, at, channel, ref }] }
 * ctx: { now, row, isDown, approval: { since } | null, canonical: { decisionRequired, decisionQuestion, at } | null,
 *        oursByChannel: { decisiv: [ms], dtna: [ms], relay: [ms] }, correctionAt: ms | null }
 */
function weOwe(events, ctx) {
  const c = ctx || {};
  const evs = (Array.isArray(events) ? events : []).filter((e) => e && !e.hidden);
  const ours = c.oursByChannel || {};
  const open = [];
  const answered = [];
  for (const e of evs) {
    const q = e.evidence && e.evidence.question;
    if (!q) continue;
    const ch = q.channel || 'decisiv';
    const list = ch === 'relay' ? (ours.relay || []) : (ours[ch] || []).concat(ch === 'decisiv' ? (ours.dtna || []) : []);
    const reply = list.filter((t) => t > e.at).sort((a, b) => a - b)[0];
    if (reply != null) answered.push({ askedAt: e.at, at: reply, channel: ch, ref: e.sourceRef });
    else open.push({ key: 'answer', text: 'answer to "' + _s(q.text).slice(0, 80) + '"', at: e.at, blocking: true, ref: e.sourceRef, asked: true });
  }
  const cn = c.canonical;
  if (cn && cn.decisionRequired && cn.decisionQuestion) {
    open.push({ key: 'answer', text: 'answer to "' + _s(cn.decisionQuestion).slice(0, 80) + '"', at: Number.isFinite(cn.at) ? cn.at : c.now, blocking: true, ref: 'canonical', asked: true });
  }
  let approvalSince = c.approval && Number.isFinite(c.approval.since) ? c.approval.since : null;
  if (approvalSince == null) {
    const approved = evs.filter((e) => e.kind === 'estimate_approved').map((e) => e.at);
    const pending = evs.filter((e) => e.kind === 'estimate_submitted' && !approved.some((t) => t > e.at)).sort((a, b) => a.at - b.at)[0];
    if (pending) approvalSince = pending.at;
  }
  if (approvalSince != null) {
    open.push({ key: 'approval', text: 'estimate approval (requested ' + md(approvalSince) + ')', at: approvalSince, blocking: true, ref: 'approval' });
  }
  const complete = evs.filter((e) => e.kind === 'repair_complete');
  for (const e of evs) {
    if (e.kind !== 'completion_conflict' || !(e.evidence && e.evidence.claimSource === 'relay')) continue;
    if (complete.some((r) => r.at > e.at)) continue;
    if (Number.isFinite(c.correctionAt) && c.correctionAt > e.at) continue;
    if (!open.some((o) => o.key === 'correct')) open.push({ key: 'correct', text: 'correct AAP status', at: e.at, blocking: false, ref: e.sourceRef });
  }
  const rl = c.row && c.row.rtLocation;
  if (complete.length && c.isDown && rl && rl.cls === 'AT_YARD') {
    open.push({ key: 'flip', text: 'verify and flip to Active in AAP', at: complete[0].at, blocking: true, ref: 'flip' });
  }
  open.sort((a, b) => a.at - b.at);
  return { open, answered };
}

/** waitingOn(events, open, names) -> { owner, label, since } | null */
function waitingOn(events, open, names) {
  const blocking = (open || []).filter((o) => o.blocking);
  if (blocking.length) return { owner: 'amazon', label: 'Amazon', since: Math.min(...blocking.map((o) => o.at)) };
  const evs = (Array.isArray(events) ? events : [])
    .filter((e) => e && !e.hidden && e.owner && !NON_OWNER_KINDS.has(e.kind))
    .slice().sort((a, b) => _t(a) - _t(b));
  if (!evs.length) return null;
  const newest = evs[evs.length - 1];
  const label = ownerLabel(newest.owner, newest, names);
  let since = _t(newest);
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i];
    if (e.owner !== newest.owner || ownerLabel(e.owner, e, names) !== label) break;
    since = Math.min(since, e.at);
  }
  return { owner: newest.owner, label, since };
}

/** lastOurs(events) -> { headline, at, channel } | null (newest event with actor_side 'ours'). */
function lastOurs(events) {
  const evs = (Array.isArray(events) ? events : []).filter((e) => e && !e.hidden && e.actorSide === 'ours')
    .slice().sort((a, b) => _t(a) - _t(b));
  const e = evs[evs.length - 1];
  if (!e) return null;
  const headline = e.kind === 'relay_update_posted' ? 'Relay update posted' : (e.userHeadline || e.headline);
  return { headline, at: _t(e), channel: channelOf(e), kind: e.kind };
}

module.exports = { NON_OWNER_KINDS, ownerLabel, channelOf, weOwe, waitingOn, lastOurs };
