'use strict';
/**
 * repair-timeline/dedupe.js — dedupe and spans over candidate events (design §8, MF-6, §28.2). Pure.
 *
 * Rules, in order:
 *   1. Same (source, ref) -> one event; later sightings are confirmations.
 *   4. Reposts: a reply / tow request whose normalized text matches an earlier one from another
 *      author within 72 h is a confirmation of the earlier event.
 *   2. Value chains (MF-6): a claim equal to the NEWEST event of its chain is a confirmation; any
 *      other value, even one seen earlier, is a new event with prev_value = that newest value.
 *   3. Spans: only parts_backorder, the parts-ETA-held confirmations on parts_eta, and
 *      relay_update_posted. followup_sent and call_attempt are never merged (§28.2).
 *   repair_complete: the first credible completion is the event; later ones confirm it.
 */

const HOUR = 60 * 60 * 1000;
const REPOST_MS = 72 * HOUR;
const CONF_MAX = 30;
const HOLD_RE = /hold\s*\(parts\)|\bb\/o\b|back\s*-?\s*order/i;

function _conf(c) { return { at: c.at, source: c.confirmSource || c.source, party: (c.slots && c.slots.party) || null }; }
function _push(ev, c) {
  ev._conf.push(_conf(c));
  if (ev._conf.length > CONF_MAX) ev._conf = ev._conf.slice(-CONF_MAX);
  ev._last = Math.max(ev._last, c.at);
}
function _clone(c) {
  const e = Object.assign({}, c, { slots: Object.assign({}, c.slots || {}), evidence: Object.assign({}, c.evidence || {}) });
  e._conf = [];
  e._last = c.at;
  return e;
}
function _overlap(a, b) {
  if (!a || !b) return false;
  const s = a.length <= b.length ? a : b;
  const l = a.length <= b.length ? b : a;
  return s.length >= 24 && l.includes(s);
}

/** run(candidates) -> events sorted by at (oldest first), with evidence.confirmations, span, prevValue/newValue, sortAt. */
function run(candidates) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && Number.isFinite(c.at) && c.kind && c.sourceRef)
    .slice().sort((a, b) => (a.at - b.at) || String(a.sourceRef).localeCompare(String(b.sourceRef)));
  const out = [];
  const byRef = new Map();
  const chains = new Map();      // chain -> newest kept event
  const reposts = [];            // kept events that can absorb reposts
  let backorder = null;          // open backorder span event
  let relaySpan = null;
  let complete = null;
  for (const c of list) {
    const key = c.source + '|' + c.sourceRef;
    if (byRef.has(key)) { _push(byRef.get(key), c); continue; }
    if (c.norm) {
      const hit = reposts.find((e) => e.kind === c.kind && c.at - e.at <= REPOST_MS && e.authorKey !== c.authorKey && _overlap(e.norm, c.norm));
      if (hit) { _push(hit, c); continue; }
    }
    if (c.kind === 'parts_backorder') {
      if (backorder) { _push(backorder, c); continue; }
      const e = _clone(c);
      e.sourceRef = 'parts_backorder:' + c.sourceRef;
      e._span = true;
      backorder = e;
      chains.delete('parts_status');
      out.push(e); byRef.set(e.source + '|' + e.sourceRef, e);
      continue;
    }
    if (c.kind === 'parts_arrived' && backorder) {
      backorder._ended = c.at;
      c.slots = Object.assign({}, c.slots, { backorderSince: backorder.at });
      backorder = null;
    }
    if (c.kind === 'stage_changed' && backorder && c.value) {
      if (HOLD_RE.test(String(c.slots && c.slots.detail || ''))) _push(backorder, c);
    }
    if (c.kind === 'relay_update_posted') {
      if (relaySpan) { _push(relaySpan, c); continue; }
      const e = _clone(c);
      e.sourceRef = 'relay_update_posted:' + c.sourceRef;
      e._span = true;
      relaySpan = e;
      out.push(e); byRef.set(e.source + '|' + e.sourceRef, e);
      continue;
    }
    if (c.kind === 'repair_complete') {
      if (complete) { _push(complete, c); continue; }
      complete = _clone(c);
      out.push(complete); byRef.set(key, complete);
      continue;
    }
    if (c.chain) {
      const newest = chains.get(c.chain) || null;
      if (newest && String(newest.value) === String(c.value)) {
        _push(newest, c);
        if (c.chain === 'parts_eta') newest._held = true;
        continue;
      }
      const e = _clone(c);
      if (c.chain === 'etr') e.kind = newest ? 'etr_revised' : 'etr_provided';
      e.prevValue = newest ? newest.value : null;
      e.newValue = c.value;
      if (newest) {
        if (c.chain === 'etr') e.slots.prev = newest.value;
        if (c.chain === 'parts_eta') { e.slots.prev = newest.value; if (newest._held) newest._ended = c.at; }
      }
      chains.set(c.chain, e);
      out.push(e); byRef.set(key, e);
      continue;
    }
    const e = _clone(c);
    out.push(e); byRef.set(key, e);
    if (c.norm) reposts.push(e);
  }
  return out.map((e) => {
    const span = e._span || e._held ? {
      since: e.at, lastConfirmedAt: e._last, count: 1 + e._conf.length, endedAt: e._ended != null ? e._ended : null,
      confirmations: e._conf.slice(),
    } : null;
    const evidence = Object.assign({}, e.evidence, { confirmations: e._conf.slice() });
    const sortAt = span && span.endedAt == null ? span.lastConfirmedAt : e.at;
    const r = Object.assign({}, e, { span, evidence, sortAt, prevValue: e.prevValue == null ? null : e.prevValue, newValue: e.newValue == null ? null : e.newValue });
    if (span) r.slots = Object.assign({}, r.slots, { span: { since: span.since, lastConfirmedAt: span.lastConfirmedAt, count: span.count } });
    delete r._conf; delete r._last; delete r._span; delete r._held; delete r._ended;
    return r;
  }).sort((a, b) => (a.at - b.at) || String(a.sourceRef).localeCompare(String(b.sourceRef)));
}

module.exports = { run, REPOST_MS, CONF_MAX };
