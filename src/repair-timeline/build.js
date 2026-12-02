'use strict';
/**
 * repair-timeline/build.js — buildUnit(row, ctx) (design §6.3, §10, §15.1, §28).
 *
 * Order: episode open/close/reopen -> manual sync -> the other adapters -> dedupe -> one tx
 * (episode upsert, event upserts, manual hide rule, rt_unit_state with status_json) -> rev bumps
 * only when something changed. A unit whose inputs fingerprint is unchanged is skipped.
 * No network, AI or file I/O inside the transaction; nothing outside rt_* is written.
 *
 * ctx: { now, stores: { notesStore, decisivCaseCache, dtnaCaseCache, canonicalState, emailLedger,
 *        loadEmailMessages }, rawNotes: { [unitId]: [...] }, force, rtStore }
 */

const crypto = require('crypto');
const CE = require('../autopilot/completion-evidence');
const T = require('./templates');
const EP = require('./episodes');
const SRC = require('./sources');
const DD = require('./dedupe');
const OW = require('./owner');
const LOC = require('./location');
const OOS = require('../autopilot/out-of-scope');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BUILD_V = 1;
const EST_RE = /https?:\/\/(?:volvopg\.asist|pssmfleet|paccarpg)\.decisiv\.net\/fleet\/estimates\/(\d+)/i;
const DTNA_RE = /dtna\.my\.site\.com\/Servicetracker\/s\/case\/([A-Za-z0-9]+)/i;
const SPAN_KINDS = new Set(['parts_backorder', 'relay_update_posted', 'parts_eta']);
const JOURNEY_READ_TRIES = 3;   // journey.js MAX_READ_TRIES: a retired WR whose detail read gave up

function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }
function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _isDown(row) { return /unavail/i.test(_s(row && (row.lifecycleState || row.atsState))); }

function estIdOf(row) {
  const r = row || {};
  for (const u of [r.offsiteShopEventUrl, r.savedOffsiteUrl, r.asistSrUrl]) {
    const m = EST_RE.exec(_s(u));
    if (m) return m[1];
  }
  return '';
}
function decisivCaseOf(row, cache) {
  const id = estIdOf(row);
  if (!id || !_isObj(cache)) return null;
  const e = cache[id] || (_isObj(cache.cases) ? cache.cases[id] : null);
  return _isObj(e) && e.ok !== false ? e : null;
}
function dtnaCaseOf(row, cache) {
  if (!_isObj(cache) || !_isObj(cache.cases)) return null;
  const r = row || {};
  for (const u of [r.offsiteShopEventUrl, r.savedOffsiteUrl, r.asistSrUrl]) {
    const m = DTNA_RE.exec(_s(u));
    if (m && _isObj(cache.cases[m[1]])) return cache.cases[m[1]];
  }
  return null;
}

const FP_ROW_KEYS = ['equipmentId', 'lifecycleState', 'lifecycleReason', 'vendor', 'dealerName', 'serviceState', 'subState',
  'workRequestId', 'created', 'issueDetails', 'domicileSite', 'geofence', 'offsiteShopEventUrl', 'savedOffsiteUrl', 'asistSrUrl',
  'offsiteStage', 'offsiteStageDetail', 'offsiteStageSince', 'offsiteStageHistory', 'asistNotes', 'fullConversation', 'offsiteFacts',
  'relayFacts', '_secondaryWRs', 'estimateStatus', 'rtLocation', 'repairTimeline', 'decisivCheckedInAt', 'towRefs'];

function _localDayHour(ms) { const d = new Date(ms); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate() + 'T' + d.getHours(); }

/** inputsFp(...) -> sha1 of the build inputs (§15.1). */
function inputsFp(x) {
  const row = x.row || {};
  const pick = {};
  for (const k of FP_ROW_KEYS) pick[k] = row[k];
  const ne = x.notesEntry || {};
  const ledgerMax = (x.ledgerAll || []).reduce((m, r) => Math.max(m, r.updated_at || 0), 0);
  return sha1(JSON.stringify({
    v: BUILD_V, tv: T.TEMPLATE_V, row: pick, dc: x.dc || null, dtna: x.dtna ? x.dtna.lastCommentAt || (x.dtna.comments || []).length : null,
    ledger: [(x.ledgerAll || []).length, ledgerMax], commitments: (x.commitments || []).length,
    manual: ne.manualEntries || [], hidden: ne.hiddenEntries || [], archive: (ne.timelineArchive || []).map((a) => a && a.closedAt),
    meta: x.metaMax || 0, raw: !!x.raw, emails: x.emailEntries || 0, canon: x.canon || null, day: _localDayHour(x.now), loc: x.loc || null,
    jr: x.journey || null,
  }));
}

function _lifecycleCand(pe, row, ep) {
  const kind = pe.kind;
  const slots = kind === 'lifecycle_oos' ? { reason: _s(row.lifecycleReason) } : (kind === 'lifecycle_active' ? { days: pe.days } : {});
  const ref = kind === 'lifecycle_active' ? pe.sourceRef + ':' + (ep.reopenCount || 0) : pe.sourceRef;
  return { kind, at: pe.at, atPrecision: 'minute', source: 'aap', sourceRef: ref, verification: 'Confirmed', owner: '', actorSide: 'ours', slots, evidence: { channel: 'aap' } };
}

// Confirmed location transitions (location.js, design §16) -> events. Owner Dealer only on arrival.
function _locationCand(t) {
  return { kind: t.kind, at: t.at, atPrecision: 'minute', source: 'location', sourceRef: 'loc:' + t.kind + ':' + t.at, verification: 'Confirmed',
    owner: t.kind === 'arrived_dealer' ? 'dealer' : '', actorSide: 'system',
    slots: { fix: t.source || '', dealer: t.dealer || '', city: t.city || '', site: t.site || '' }, evidence: { channel: 'location' } };
}

// AAP work-order status milestone (design §7.1 AAP row, brief decision 10): the row's WO status differs
// from status_json.lastWo of the previous build of the same episode -> one event at the observed time.
// The stored event persists; the next build compares against the new lastWo, so it is emitted once.
function _woLabel(lastWo) {
  const [st, sub] = _s(lastWo).split('|');
  const a = _s(st).trim();
  const b = _s(sub).trim();
  return a && b && a.toLowerCase() !== b.toLowerCase() ? a + ' (' + b + ')' : (a || b);
}
function _woStatusCand(prev, row, ep, now) {
  if (!_isObj(prev) || prev.episodeId !== ep.episodeId || typeof prev.lastWo !== 'string') return null;
  const cur = _s(row.serviceState) + '|' + _s(row.subState);
  const was = _woLabel(prev.lastWo);
  const is = _woLabel(cur);
  if (!was || !is || prev.lastWo === cur) return null;
  return { kind: 'wo_status', at: now, atPrecision: 'minute', source: 'aap', sourceRef: 'wo:' + sha1(prev.lastWo + '>' + cur + '|' + now).slice(0, 12),
    verification: 'Confirmed', owner: '', actorSide: 'system', slots: { old: was, new: is }, evidence: { channel: 'aap' } };
}

// Repair journey context (autopilot defects item 10). journey_json (journey.js) of this episode -> one wr_context
// event per retired WR and one wr_handoff event per tracking handoff. Context only: no owner, never a We owe item,
// nothing drafts on these WRs. Handoffs are the recorded ones plus the link chain that leads to the tracked WR
// (a journey first built after both WRs existed has no recorded handoff). A link from a tow WR is never a handoff.
function _journeyOf(state, ep) {
  const j = state && _isObj(state.journey) ? state.journey : null;
  return j && j.episodeId === ep.episodeId && Array.isArray(j.members) ? j : null;
}
function _vendorLabel(m) { return _s(m && (m.vendorName || m.vendor)).trim(); }
function _wrHighlight(m) {
  const dg = _isObj(m.digest) ? m.digest : {};
  const vc = _isObj(dg.vendorComment) ? dg.vendorComment : null;
  if (m.kind === '1P' && vc && OOS.VENDOR_SIGNAL_RE.test(_s(vc.text))) return '1P out of scope: ' + (OOS.quoteOf(vc.text) || '');
  if (Array.isArray(dg.flags) && dg.flags.includes('AFP_DEALER_REFERRAL')) return 'AFP Dealer Referral';
  return '';
}
function _journeyCands(j) {
  const out = [];
  const members = j.members.filter((m) => _isObj(m) && _s(m.wrId).trim());
  const byId = new Map(members.map((m) => [_s(m.wrId).trim(), m]));
  for (const m of members) {
    // A stored event keeps its first headline, so wait for the retirement read (final status + digest) or its give-up.
    if (!m.retiredAt || !(m.digest || m.backfilled || (m.readTries || 0) >= JOURNEY_READ_TRIES)) continue;
    const at = _ms(m.completedAt) != null ? _ms(m.completedAt) : _ms(m.retiredAt);
    if (at == null) continue;
    out.push({ kind: 'wr_context', at, atPrecision: 'minute', source: 'journey', sourceRef: 'wr:' + _s(m.wrId).trim(), verification: 'Confirmed',
      owner: '', actorSide: 'system',
      slots: { vendor: _vendorLabel(m), title: _s(m.title), outcome: /cancel/i.test(_s(m.status)) ? 'cancelled' : 'completed', doneAt: at, highlight: _wrHighlight(m) },
      evidence: { channel: 'aap', wrId: _s(m.wrId).trim(), kind: _s(m.kind) } });
  }
  const pairs = new Map();
  const add = (fromId, toId, at, basis) => {
    const a = byId.get(fromId);
    const b = byId.get(toId);
    if (!a || !b || fromId === toId || a.kind === 'tow' || b.kind === 'tow' || at == null) return;
    const key = fromId + '>' + toId;
    const prev = pairs.get(key);
    if (prev && prev.at <= at) return;
    pairs.set(key, { a, b, at, basis: basis || 'none', key });
  };
  // The link chain into the tracked WR, back to the first WR of the chain.
  const seen = new Set();
  let cur = byId.get(_s(j.trackedWrId).trim());
  while (cur && !seen.has(cur.wrId)) {
    seen.add(cur.wrId);
    const l = _isObj(cur.link) ? cur.link : null;
    const prior = l && l.to && l.basis && l.basis !== 'none' ? byId.get(_s(l.to).trim()) : null;
    if (!prior || prior.kind === 'tow') break;
    add(prior.wrId, cur.wrId, _ms(cur.wrCreatedAt) != null ? _ms(cur.wrCreatedAt) : _ms(cur.firstSeenAt), l.basis);
    cur = prior;
  }
  for (const h of Array.isArray(j.handoffs) ? j.handoffs : []) {
    if (!_isObj(h)) continue;
    const to = byId.get(_s(h.to).trim());
    const created = to ? _ms(to.wrCreatedAt) : null;
    const seenAt = _ms(h.at);
    add(_s(h.from).trim(), _s(h.to).trim(), created != null && (seenAt == null || created <= seenAt) ? created : seenAt, h.basis);
  }
  for (const p of pairs.values()) {
    out.push({ kind: 'wr_handoff', at: p.at, atPrecision: 'minute', source: 'journey', sourceRef: 'handoff:' + p.key, verification: 'Confirmed',
      owner: '', actorSide: 'system', slots: { fromVendor: _vendorLabel(p.a), toVendor: _vendorLabel(p.b), basis: p.basis },
      evidence: { channel: 'aap', from: p.a.wrId, to: p.b.wrId } });
  }
  return out;
}
/** A short fingerprint of the journey parts the timeline shows (retired WRs, digests, handoffs, tracked WR). */
function _journeyFp(j) {
  if (!j) return null;
  return j.members.map((m) => (_isObj(m) ? [m.wrId, m.retiredAt ? 1 : 0, m.completedAt || '', m.status || '', m.digest ? 1 : 0, m.link && m.link.to].join(':') : '')).join()
    + '|' + _s(j.trackedWrId) + '|' + (Array.isArray(j.handoffs) ? j.handoffs.length : 0);
}

function _completionCands(col, row, dc, now) {
  const out = [];
  const yard = _s(row.geofence || row.domicileSite);
  for (const c of col.claims.slice().sort((a, b) => a.at - b.at)) {
    const chk = c.apiStage ? { credible: true, reasons: [] }
      : CE.completionCheck({ row, dcEntry: dc, notes: col.notes, claimAt: c.at, claimSide: c.side, claimText: c.text, claimSource: c.claimSource, now });
    const precision = c.precision || 'minute';
    if (chk.credible) {
      out.push({ kind: 'repair_complete', at: c.at, atPrecision: precision, source: c.source, sourceRef: c.ref, verification: c.apiStage ? 'Confirmed' : 'Reported',
        owner: 'amazon', actorSide: 'theirs', slots: { party: c.claimSource === 'relay' ? (c.side === 'vendor' ? c.party : col.dealerShort) : c.party }, evidence: { channel: c.source } });
      continue;
    }
    const tow = chk.reasons.includes('TOW_PENDING');
    const fact = tow ? 'unit at ' + (yard || 'the yard') + ' awaiting tow to dealer'
      : (chk.reasons.includes('NO_ARRIVAL') ? 'no dealer arrival recorded' : (chk.reasons.includes('ASK') ? 'the note only asks' : 'no supporting evidence'));
    const contradictions = [];
    if (tow) contradictions.push('tow to dealer not completed');
    if (chk.reasons.includes('NO_ARRIVAL')) contradictions.push('no dealer check-in or arrival stage');
    if (chk.reasons.includes('WR_AFTER_CLAIM')) contradictions.push('work request opened after the claim');
    out.push({ kind: 'completion_conflict', at: c.at, atPrecision: precision, source: 'calc', sourceRef: 'calc:completion_conflict:' + c.ref,
      verification: 'Conflicting', owner: '', actorSide: 'system',
      slots: { who: c.claimSource === 'relay' && c.side === 'amazon' ? 'AAP internal note' : c.party, fact, contradictions },
      evidence: { claimSource: c.claimSource || c.source, reasons: chk.reasons, claimAt: c.at, channel: c.source },
      conflict: { claim: { source: c.source, at: c.at, side: c.side }, evidence: chk.reasons } });
  }
  return out;
}

function _calcCands(events, ctx) {
  const now = ctx.now;
  const out = [];
  const complete = events.filter((e) => e.kind === 'repair_complete').map((e) => e.at);
  const completeAt = complete.length ? Math.min(...complete) : null;
  const etrs = events.filter((e) => e.kind === 'etr_provided' || e.kind === 'etr_revised').sort((a, b) => a.at - b.at);
  for (let i = 0; i < etrs.length; i++) {
    const ymd = _s(etrs[i].newValue || etrs[i].value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) continue;
    const end = SRC._ymdEnd(ymd);
    const next = etrs[i + 1];
    if (now < end || (next && next.at < end) || (completeAt != null && completeAt < end)) continue;
    out.push({ kind: 'etr_missed', at: end, atPrecision: 'date', source: 'calc', sourceRef: 'calc:etr_missed:' + ymd, verification: 'Calculated',
      owner: 'dealer', actorSide: 'system', slots: { etr: ymd, noRevision: !next }, evidence: { etr: ymd } });
  }
  const etas = events.filter((e) => e.kind === 'parts_eta').sort((a, b) => a.at - b.at);
  const arrivals = events.filter((e) => e.kind === 'parts_arrived' || e.kind === 'parts_shipped').map((e) => e.at);
  for (let i = 0; i < etas.length; i++) {
    const ymd = _s(etas[i].newValue || etas[i].value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) continue;
    const end = SRC._ymdEnd(ymd);
    const next = etas[i + 1];
    if (now < end || (next && next.at < end) || arrivals.some((t) => t < end)) continue;
    out.push({ kind: 'parts_eta_missed', at: end, atPrecision: 'date', source: 'calc', sourceRef: 'calc:parts_eta_missed:' + ymd, verification: 'Calculated',
      owner: 'parts_supplier', actorSide: 'system', slots: { eta: ymd, dayAfter: end }, evidence: { eta: ymd } });
  }
  const replies = events.filter((e) => e.evidence && e.evidence.reply);
  for (const c of events.filter((e) => e.kind === 'dealer_commitment')) {
    const due = c.evidence && c.evidence.due;
    if (!Number.isFinite(due)) continue;
    const base = String(c.sourceRef).replace(/^cm:rr:/, '').split(':reply')[0];
    const cleared = replies.some((r) => r.at > c.at + MIN && !String(r.sourceRef).startsWith(base));
    if (cleared || now <= due + SRC.COMMIT_GRACE_MS) continue;
    out.push({ kind: 'commitment_missed', at: due + SRC.COMMIT_GRACE_MS, atPrecision: 'minute', source: 'calc', sourceRef: 'calc:commitment_missed:' + c.sourceRef,
      verification: 'Calculated', owner: 'dealer', actorSide: 'system', slots: { due }, evidence: { due } });
  }
  const dcYmd = ctx.dcEtr;
  const newest = etrs[etrs.length - 1];
  if (dcYmd && newest && _s(newest.newValue || newest.value) !== dcYmd) {
    const nv = _s(newest.newValue || newest.value);
    out.push({ kind: 'etr_conflict', at: newest.at, atPrecision: newest.atPrecision, source: 'calc', sourceRef: 'calc:etr_conflict:' + dcYmd + '|' + nv,
      verification: 'Conflicting', owner: 'dealer', actorSide: 'system', slots: { srcA: 'Decisiv ETR field', dateA: dcYmd, srcB: 'last stated', dateB: nv },
      evidence: {}, conflict: { claims: [{ source: 'decisiv_field', value: dcYmd }, { source: newest.source, value: nv, at: newest.at }] } });
  }
  return out;
}

function _dcEtr(dc) {
  const t = dc ? _ms(dc.etr) : null;
  if (t == null) return null;
  // The Decisiv ETR field is a date at local midnight sent as UTC; read its UTC-4/5 calendar day.
  const d = new Date(t);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** statusOf(...) -> the header model of §5 (deterministic; the AI situation is FEAT-003). */
function statusOf(x) {
  const { row, ep, events, now, col, open, waiting, lastOurs, canon } = x;
  const vis = events.filter((e) => !e.hidden);
  const days = Math.max(0, Math.floor(((ep.closedAt || now) - ep.openedAt) / DAY));
  const observed = ep.openedBasis === 'observed';
  const completion = vis.filter((e) => e.kind === 'repair_complete').sort((a, b) => a.at - b.at)[0] || null;
  // F4 (320170): a repair_complete owns the header only while it is the latest
  // lifecycle signal. A later non-ready offsite stage (row or stage_changed),
  // dealer arrival or estimate submission means a NEW estimate opened in this
  // episode, so the header falls through to the current offsite stage.
  const lastDone = vis.filter((e) => e.kind === 'repair_complete').sort((a, b) => b.at - a.at)[0] || null;
  const _notReady = (st) => !!_s(st).trim() && _s(st).trim().toLowerCase() !== 'ready';
  const _later = [];
  if (_notReady(row.offsiteStage)) _later.push(_ms(row.offsiteStageSince));
  for (const e of vis) {
    if ((e.kind === 'stage_changed' && _notReady(e.slots && e.slots.stage)) || e.kind === 'arrived_dealer' || e.kind === 'estimate_submitted') _later.push(e.at);
  }
  const supersededAt = _later.filter((t) => Number.isFinite(t)).reduce((m, t) => (m == null || t > m ? t : m), null);
  const stageCompletion = completion && !(supersededAt != null && lastDone && supersededAt > lastDone.at) ? completion : null;
  const leftYard = CE.leftYardEvidence(row, col.notes);
  let stage;
  let stageSince = null;
  if (col.towPending.pending && !leftYard && !stageCompletion) stage = 'Awaiting tow / at yard';
  else if (stageCompletion) { stage = 'Repair complete'; stageSince = stageCompletion.at; } else if (row.offsiteStage) {
    stage = T.stageLabel(row.offsiteStage, row.offsiteStageDetail);
    stageSince = _ms(row.offsiteStageSince);
  } else if (canon && canon.phase) stage = _s(canon.phase).replace(/_/g, ' ');
  else stage = 'Unknown';
  const etrs = vis.filter((e) => e.kind === 'etr_provided' || e.kind === 'etr_revised').sort((a, b) => a.at - b.at);
  const etrEv = etrs[etrs.length - 1] || null;
  const etr = etrEv ? _s(etrEv.newValue) : null;
  const etrMissed = !!(etr && vis.some((e) => e.kind === 'etr_missed' && e.evidence && e.evidence.etr === etr));
  const topLine = (observed ? '\u2265 ' : '') + days + ' days OOS \u00b7 ' + stage + (stageSince ? ' (since ' + T.md(stageSince) + ')' : '')
    + ' \u00b7 ' + (etr ? 'ETR ' + T.md(etr) + (etrMissed ? ' missed' : '') : 'ETR Unknown');
  // Next (§5, D24): oldest open We owe -> active dealer commitment -> revised ETR -> parts ETA -> Unknown.
  const today0 = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate()).getTime();
  const replies = vis.filter((e) => e.evidence && e.evidence.reply);
  const commits = vis.filter((e) => e.kind === 'dealer_commitment' && e.evidence && Number.isFinite(e.evidence.due))
    .filter((c) => {
      const base = String(c.sourceRef).replace(/^cm:rr:/, '').split(':reply')[0];
      return !replies.some((r) => r.at > c.at + MIN && !String(r.sourceRef).startsWith(base))
        && c.evidence.due >= today0 && now <= c.evidence.due + SRC.COMMIT_GRACE_MS;
    }).sort((a, b) => b.at - a.at);
  let next = 'Unknown';
  if (open.length) next = open[0].text;
  else if (commits.length) {
    const c = commits[0];
    next = c.evidence.reported ? 'check back ' + T.md(c.evidence.due) + ' (dealer asked)' : 'follow up ' + T.md(c.evidence.due) + ' (' + (c.evidence.party || 'Dealer') + ' to update)';
  } else if (etrMissed) next = 'get a revised ETR';
  else {
    const parts = vis.filter((e) => /^parts_(ordered|backorder|eta|arrived)$/.test(e.kind)).sort((a, b) => a.at - b.at);
    const lastP = parts[parts.length - 1];
    if (lastP && (lastP.kind === 'parts_ordered' || lastP.kind === 'parts_backorder')) next = 'get the parts ETA';
  }
  const waitingText = waiting ? 'Waiting on: ' + waiting.label + ' since ' + T.md(waiting.since) : 'Waiting on: Unknown';
  const weOweText = 'We owe: ' + (open.length ? open.slice(0, 3).map((o) => o.text + (o.asked ? ' (asked ' + T.md(o.at) + ')' : '')).join('; ')
    + (open.length > 3 ? ' +' + (open.length - 3) + ' more' : '') : 'nothing open');
  const lastText = lastOurs ? 'Last by us: ' + lastOurs.headline + ' ' + T.md(lastOurs.at) + (lastOurs.channel ? ' (' + lastOurs.channel + ')' : '') : '';
  const towEv = vis.filter((e) => e.kind === 'tow_requested' || e.kind === 'tow_in_progress').sort((a, b) => a.at - b.at)[0];
  const s1 = 'Repair stage: ' + stage + '.' + (col.towPending.pending && !leftYard && !stageCompletion ? ' Awaiting tow to dealer' + (towEv ? ' since ' + T.md(towEv.at) : '') + '.' : '');
  const s2 = etr ? 'ETR ' + T.md(etr) + (etrMissed ? ' missed' + (next === 'get a revised ETR' ? '; no revised date' : '') : '') + '.' : 'ETR Unknown.';
  const theirs = vis.filter((e) => e.actorSide === 'theirs').sort((a, b) => a.at - b.at);
  const lt = theirs[theirs.length - 1];
  const s3 = lt ? 'Last ' + ((lt.evidence && lt.evidence.slots && lt.evidence.slots.party) || 'outside') + ' update ' + T.md(lt.at) + ': ' + lt.headline + '.' : '';
  const conflict = vis.find((e) => e.kind === 'completion_conflict' && !completion);
  const situation = [s1, s2, s3, conflict ? 'Sources disagree: ' + conflict.headline + '.' : ''].filter(Boolean).join(' ');
  const notesRead = [row.asistScrapedAt, row._stageReadAt].map(_ms).filter((t) => t != null);
  return {
    v: 1, episodeId: ep.episodeId, openedAt: ep.openedAt, openedBasis: ep.openedBasis, closedAt: ep.closedAt || null,
    daysOos: days, observed, stage, stageSince, etr, etrMissed, topLine, next,
    waitingOn: waiting, weOwe: open.map((o) => ({ key: o.key, text: o.text, at: o.at, blocking: o.blocking })), lastOurs,
    lines: { waiting: waitingText, weOwe: weOweText, lastOurs: lastText, header: waitingText + ' \u00b7 ' + weOweText },
    situation: { method: 'fallback', text: situation },
    completion: completion ? { at: completion.at, source: completion.source } : null,
    towPending: !!(col.towPending.pending && !leftYard), notesReadAt: notesRead.length ? Math.max(...notesRead) : null,
    lastWo: _s(row.serviceState) + '|' + _s(row.subState),
    location: _isObj(row.rtLocation) ? { cls: _s(row.rtLocation.cls), source: _s(row.rtLocation.source), fixAt: _ms(row.rtLocation.fixAt) } : null,
  };
}

function _render(ev) {
  const r = T.render(ev.kind, ev.slots || {});
  const context = ev.context != null && ev.kind !== 'manual' && ev.kind !== 'email' ? ev.context : r.context;
  return { headline: r.headline, context: T.clampWords(context || '') };
}

/**
 * buildUnit(row, ctx) -> { ok, available, changed, rev, episodeId, skipped }
 */
function buildUnit(row, ctx) {
  const c = ctx || {};
  const S = c.rtStore || require('./store');
  if (!S.ready()) return { ok: false, available: false };
  const now = Number.isFinite(c.now) ? c.now : Date.now();
  const r = _isObj(row) ? row : {};
  const unitId = _s(r.equipmentId).trim();
  if (!unitId) return { ok: false, available: true, code: 'NO_UNIT' };
  const stores = c.stores || {};
  const notesEntry = _isObj(stores.notesStore) && _isObj(stores.notesStore[unitId]) ? stores.notesStore[unitId] : {};
  const dc = decisivCaseOf(r, stores.decisivCaseCache);
  const dtna = dtnaCaseOf(r, stores.dtnaCaseCache);
  const canon = _isObj(stores.canonicalState) && _isObj(stores.canonicalState.units) ? stores.canonicalState.units[unitId] || null : null;
  const raw = c.rawNotes && Array.isArray(c.rawNotes[unitId]) ? c.rawNotes[unitId] : null;
  const state = S.getUnitState(unitId);
  const episodes = S.episodesOf(unitId);
  const apCase = S.currentApCase(unitId);
  const down = _isDown(r);
  const ledgerAll = S.ledgerRows(unitId, 0);
  const commitAll = S.commitmentRows(unitId, 0);
  const emailEntries = stores.emailLedger && _isObj(stores.emailLedger.entries) ? Object.keys(stores.emailLedger.entries).length : 0;
  const fp = inputsFp({
    row: r, notesEntry, dc, dtna, ledgerAll, commitments: commitAll, metaMax: S.maxManualMetaCreated(unitId), raw: !!raw,
    emailEntries, canon: canon ? { d: canon.decisionRequired, q: canon.decisionQuestion, p: canon.phase } : null, now,
    loc: state && state.location && Array.isArray(state.location.transitions) ? state.location.transitions.map((t) => t && (t.kind + ':' + t.at)).join() : null,
    journey: state && _isObj(state.journey) && Array.isArray(state.journey.members) ? _journeyFp(state.journey) : null,
  });
  if (!c.force && !raw && state && state.inputsFp === fp) return { ok: true, available: true, changed: false, skipped: true, rev: state.rev };

  const plan = EP.plan({ unitId, row: r, isDown: down, episodes, apCase, now });
  if (!plan.episode) {
    const rev = S.tx(() => S.putUnitState(unitId, { inputsFp: fp, statusJson: state ? state.statusJson : null, builtAt: now, bump: false }, now));
    return { ok: true, available: true, changed: false, rev, episodeId: null };
  }
  const ep = plan.episode;
  const since = ep.openedAt - 3 * DAY;
  const ledger = ledgerAll.filter((x) => x.at >= since);
  const commitments = Array.isArray(commitAll) ? commitAll.filter((x) => x.at >= since) : null;
  const existingList = S.eventsOfEpisode(unitId, ep.episodeId);
  const existing = new Map(existingList.map((e) => [e.source + '|' + e.sourceRef, e]));
  const email = SRC.emailCache({ ledger: stores.emailLedger, loadMessages: stores.loadEmailMessages, dealerName: r.dealerName, vendor: r.vendor, decisivCase: dc });

  const col = SRC.collect({
    row: r, unitId, episode: ep, now, decisivCase: dc, dtnaCase: dtna, ledger, commitments, notesEntry,
    manualMeta: S.manualMetaOf(unitId), rawNotes: raw, existing, email,
  });
  const cands = col.candidates.slice();
  for (const pe of plan.events) cands.push(_lifecycleCand(pe, r, ep));
  for (const t of LOC.transitionsOf(state && state.location, ep.episodeId)) cands.push(_locationCand(t));
  const journey = _journeyOf(state, ep);
  if (journey) for (const jc of _journeyCands(journey)) cands.push(jc);
  const wo = _woStatusCand(state && state.status, r, ep, now);
  if (wo) cands.push(wo);
  const dcEtr = _dcEtr(dc);
  if (dcEtr && !cands.some((x) => x.chain === 'etr')) {
    const at = _ms(dc.updatedAt) || _ms(dc.scrapedAt) || now;
    if (at >= ep.openedAt) cands.push({ kind: 'etr_provided', at, atPrecision: 'minute', source: 'decisiv', sourceRef: 'dcetr:' + dcEtr, verification: 'Confirmed',
      owner: 'dealer', actorSide: 'theirs', slots: { etr: dcEtr, party: col.dealerShort }, evidence: { channel: 'decisiv' }, chain: 'etr', value: dcEtr });
  }
  for (const x of _completionCands(col, r, dc, now)) cands.push(x);
  let events = DD.run(cands);
  for (const x of _calcCands(events, { now, dcEtr: events.some((e) => e.sourceRef === 'dcetr:' + dcEtr) ? null : dcEtr })) events.push(x);

  const owe1 = OW.weOwe(events, { now, row: r, isDown: down, oursByChannel: col.oursByChannel, correctionAt: col.correctionAt, canonical: null, approval: null });
  for (const a of owe1.answered) {
    events.push({ kind: 'question_answered', at: a.at, atPrecision: 'minute', source: a.channel === 'relay' ? 'relay' : (a.channel === 'dtna' ? 'dtna' : 'decisiv'),
      sourceRef: 'qa:' + a.ref, verification: 'Completed action', owner: 'dealer', actorSide: 'ours', slots: { askedAt: a.askedAt }, evidence: { channel: a.channel }, span: null, sortAt: a.at });
  }

  const rows = events.map((e) => {
    const rd = _render(e);
    const evidence = Object.assign({}, e.evidence || {}, { slots: e.slots || {} });
    return {
      unitId, episodeId: ep.episodeId, kind: e.kind, at: e.at, atPrecision: e.atPrecision, sortAt: e.sortAt != null ? e.sortAt : e.at,
      source: e.source, sourceRef: e.sourceRef, verification: e.verification, owner: e.owner || '', actorSide: e.actorSide,
      headline: rd.headline, context: rd.context, contextMethod: e.contextMethod || (e.context ? 'clip' : 'template'),
      evidence, span: e.span || null, prevValue: e.prevValue == null ? null : e.prevValue, newValue: e.newValue == null ? (e.value == null ? null : e.value) : e.newValue,
      conflict: e.conflict || null, templateV: T.TEMPLATE_V, metaTime: e.metaTime === true,
    };
  });

  const approvalOpen = _s(r.offsiteStage).toLowerCase() === 'approval' && !/approved/i.test(_s(r.offsiteStageDetail)) ? { since: _ms(r.offsiteStageSince) } : null;
  const canonQ = canon && canon.decisionRequired && canon.decisionQuestion ? { decisionRequired: true, decisionQuestion: canon.decisionQuestion, at: _ms(canon.updatedAt) } : null;

  const result = S.tx(() => {
    let changed = S.upsertEpisode(ep, now);
    for (const ev of rows) if (S.upsertEvent(ev, now).changed) changed = true;
    // §6.3 manual hide rule: only while down, never on a blip-reopen build, never on a closed episode.
    if (down && !plan.blip && ep.closedAt == null) {
      const hiddenSigs = new Set((Array.isArray(notesEntry.hiddenEntries) ? notesEntry.hiddenEntries : []).map(SRC.sigOf));
      const manualSigs = new Set((Array.isArray(notesEntry.manualEntries) ? notesEntry.manualEntries : []).map(SRC.sigOf));
      const resets = (Array.isArray(notesEntry.timelineArchive) ? notesEntry.timelineArchive : [])
        .map((a) => _ms(a && a.closedAt)).filter((t) => t != null && t >= ep.openedAt);
      const cut = resets.length ? Math.max(...resets) : null;
      for (const ev of S.eventsOfEpisode(unitId, ep.episodeId)) {
        if ((ev.source !== 'manual' && ev.source !== 'email') || ev.hidden) continue;
        if (cut != null && !(ev.firstSeenAt > cut)) continue;
        const sig = ev.evidence && ev.evidence.sig;
        if (sig == null) continue;
        if ((hiddenSigs.has(sig) || !manualSigs.has(sig)) && S.setHidden(ev.eventId, now)) changed = true;
      }
    }
    const stored = S.eventsOfEpisode(unitId, ep.episodeId).map((e) => Object.assign({}, e, { slots: e.evidence && e.evidence.slots }));
    const owe = OW.weOwe(stored, { now, row: r, isDown: down, oursByChannel: col.oursByChannel, correctionAt: col.correctionAt, canonical: canonQ, approval: approvalOpen });
    const names = { dealer: col.dealerShort, vendor: col.vendorShort };
    const waiting = OW.waitingOn(stored, owe.open, names);
    const status = statusOf({ row: r, ep, events: stored, now, col, open: owe.open, waiting, lastOurs: OW.lastOurs(stored), canon });
    const statusJson = JSON.stringify(status);
    if (!state || state.statusJson !== statusJson) changed = true;
    const rev = S.putUnitState(unitId, { inputsFp: fp, statusJson, builtAt: now, bump: changed }, now);
    return { changed, rev };
  });
  return { ok: true, available: true, changed: result.changed, rev: result.rev, episodeId: ep.episodeId };
}

module.exports = { buildUnit, inputsFp, statusOf, estIdOf, decisivCaseOf, dtnaCaseOf, SPAN_KINDS, BUILD_V };
