'use strict';
/**
 * repair-timeline/view.js — the IPC payloads for repair-timeline:get / :episodes (design §15.1).
 *
 * get -> { ok, available, rev, unitId, episode, status, events[], total, legacyLines[], reason }.
 * Span headlines are re-rendered from span_json so counts stay current (the stored headline is
 * never rewritten). Manual / email events carry `entry`, the raw stored notesStore line, because the
 * legacy hide / edit IPC matches on its signature; every displayed field is redacted in the
 * renderer too. Events of a closed episode are readOnly.
 */

const T = require('./templates');
const EP = require('./episodes');
const OW = require('./owner');
const SRC = require('./sources');

const LEGACY_MAX = 40;
const SOURCE_LABELS = Object.freeze({
  aap: 'AAP', relay: 'Relay Garage', relay_reported: 'Relay Garage', decisiv: 'Decisiv', dtna: 'DTNA', ledger: 'Fleet Ops',
  location: 'Location', calc: 'Fleet Ops', manual: 'Manual', email: 'Email', journey: 'AAP',
});
let _LINE_RE = null;
function _lineRe() {
  if (_LINE_RE) return _LINE_RE;
  try { _LINE_RE = require('../orcha/timeline-text').LINE_RE; } catch (_) { _LINE_RE = /^(\d{1,2}\/\d{1,2})\s+[-\u2013]\s+(.+)$/; }
  return _LINE_RE;
}
function _s(v) { return v == null ? '' : String(v); }

function sourceLabel(ev) {
  if (ev.source === 'manual') return ev.evidence && ev.evidence.imported ? 'Manual (imported)' : 'Manual \u00b7 Amazon';
  if (ev.source === 'ledger' && ev.evidence && ev.evidence.channel) return 'Fleet Ops (' + (SOURCE_LABELS[ev.evidence.channel] || ev.evidence.channel) + ')';
  return SOURCE_LABELS[ev.source] || ev.source;
}

/** legacyLines(row, notesEntry) -> non-manual lines of unit.repairTimeline, newest first, <= 40. */
function legacyLines(row, notesEntry) {
  const manual = new Set((notesEntry && Array.isArray(notesEntry.manualEntries) ? notesEntry.manualEntries : []).map(SRC.sigOf));
  const re = _lineRe();
  const out = [];
  for (const line of _s(row && row.repairTimeline).split('\n')) {
    const t = line.trim();
    if (!t || manual.has(SRC.sigOf(t))) continue;
    const m = re.exec(t);
    if (!m) continue;
    out.push({ md: m[1], text: m[m.length - 1], raw: t });
  }
  return out.reverse().slice(0, LEGACY_MAX);
}

function _entryFor(ev, notesEntry) {
  if (ev.source !== 'manual' && ev.source !== 'email') return undefined;
  const entries = notesEntry && Array.isArray(notesEntry.manualEntries) ? notesEntry.manualEntries : [];
  return entries.find((e) => SRC.manualRefOf(ev.episodeId, e) === ev.sourceRef) || null;
}

/** eventPayload(ev, { notesEntry, names, readOnly }) -> one event for the renderer. */
function eventPayload(ev, opts) {
  const o = opts || {};
  const slots = (ev.evidence && ev.evidence.slots) || {};
  let headline = ev.headline;
  if (ev.span && (ev.kind === 'parts_backorder' || ev.kind === 'relay_update_posted' || ev.kind === 'parts_eta')) {
    headline = T.render(ev.kind, Object.assign({}, slots, { span: ev.span })).headline;
  }
  const ev2 = Object.assign({}, ev, { slots });
  const evidence = Object.assign({}, ev.evidence || {});
  delete evidence.slots;
  const out = {
    id: ev.eventId, kind: ev.kind, at: ev.at, atPrecision: ev.atPrecision, sortAt: ev.sortAt, source: ev.source, sourceLabel: sourceLabel(ev),
    verification: ev.verification, owner: ev.owner, ownerLabel: ev.owner ? OW.ownerLabel(ev.owner, ev2, o.names) : '', actorSide: ev.actorSide,
    headline: ev.userHeadline || headline, originalHeadline: ev.userHeadline ? headline : null, context: ev.context, contextMethod: ev.contextMethod,
    span: ev.span, prevValue: ev.prevValue, newValue: ev.newValue, conflict: ev.conflict,
    evidence: { confirmations: evidence.confirmations || [], text: evidence.text ? _s(evidence.text).slice(0, 300) : '', channel: evidence.channel || '', reasons: evidence.reasons || undefined },
    readOnly: !!o.readOnly,
  };
  const entry = _entryFor(ev, o.notesEntry);
  if (entry !== undefined) out.entry = entry;
  return out;
}

function _clampInt(v, lo, hi, dflt) {
  if (!Number.isInteger(v)) return dflt;
  return Math.min(hi, Math.max(lo, v));
}

/**
 * get({ unitId, row, notesEntry, episodeId, offset, limit, now, rtStore }) -> payload (§15.1).
 * The caller builds the unit first when needed; get itself only reads.
 */
function get(x) {
  const S = x.rtStore || require('./store');
  const unitId = _s(x.unitId);
  const now = Number.isFinite(x.now) ? x.now : Date.now();
  if (!S.ready()) return { ok: true, available: false, unitId };
  const eps = S.episodesOf(unitId);
  let ep = null;
  if (x.episodeId) {
    ep = eps.find((e) => e.episodeId === x.episodeId) || null;
    if (!ep) return { ok: false, code: 'NOT_FOUND', field: 'episodeId' };
  } else ep = EP.currentEpisode(eps, now);
  const state = S.getUnitState(unitId);
  const legacy = legacyLines(x.row, x.notesEntry);
  if (!ep) return { ok: true, available: true, rev: state ? state.rev : 0, unitId, episode: null, status: null, events: [], total: 0, legacyLines: legacy, reason: null };
  const offset = _clampInt(x.offset, 0, 1000, 0);
  const limit = _clampInt(x.limit, 1, 50, offset ? 20 : 5);
  const readOnly = ep.closedAt != null;
  let status = state && state.status && state.status.episodeId === ep.episodeId ? state.status : null;
  // The AI wording (ai-summary.js) is shown only while the deterministic sentences it was made from are current.
  if (status && state.situation) status = Object.assign({}, status, { situation: require('./ai-summary').situationFor(status, state.situation) });
  const names = { dealer: SRC.shortParty(x.row && x.row.dealerName) || 'Dealer', vendor: SRC.shortParty(x.row && x.row.vendor) || 'Vendor' };
  const events = S.listEvents(unitId, ep.episodeId, { offset, limit }).map((e) => eventPayload(e, { notesEntry: x.notesEntry, names, readOnly }));
  const diag = S.listEvents(unitId, ep.episodeId, { offset: 0, limit: 1000 }).filter((e) => e.kind === 'diagnosis')[0];
  const reason = diag && diag.evidence && diag.evidence.slots && diag.evidence.slots.component ? diag.evidence.slots.component : null;
  return {
    ok: true, available: true, rev: state ? state.rev : 0, unitId,
    episode: { episodeId: ep.episodeId, openedAt: ep.openedAt, openedBasis: ep.openedBasis, closedAt: ep.closedAt, readOnly },
    status, events, total: S.countEvents(unitId, ep.episodeId), legacyLines: legacy, reason,
  };
}

/** episodes({ unitId, rtStore }) -> { ok, episodes: [{ episodeId, openedAt, closedAt, count }] } */
function episodes(x) {
  const S = x.rtStore || require('./store');
  if (!S.ready()) return { ok: true, episodes: [] };
  const unitId = _s(x.unitId);
  return { ok: true, episodes: S.episodesOf(unitId).map((e) => ({ episodeId: e.episodeId, openedAt: e.openedAt, closedAt: e.closedAt, count: S.countEvents(unitId, e.episodeId) })) };
}

module.exports = { get, episodes, eventPayload, legacyLines, sourceLabel, SOURCE_LABELS };
