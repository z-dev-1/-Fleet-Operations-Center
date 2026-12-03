'use strict';
/**
 * repair-timeline/ai-summary.js — the only AI use of the repair timeline (design §12).
 *
 * One call per unit per input fingerprint, only inside the cycle (never per event, never per render,
 * never from the IPC get). It words the Status situation from the deterministic sentences and
 * condenses up to 6 free-text dealer notes (dealer_replied events whose context is a clip).
 * Structured milestones never reach the AI: they are templates.
 *
 *  - Fingerprint: sha1(AI_V | unit | episode | deterministic sentences | sorted note ids + text sha1).
 *    A stored result with the same fingerprint is reused.
 *  - Gate (per field): every date / number / id, every run of two or more capitalised words and
 *    every all-caps token of 3+ letters in the output must appear in the input; word limits; then
 *    the main redactForSharing. A field that fails falls back to the deterministic text.
 *  - Caps: settings.repairTimeline.ai.dailyMax per local day (rt_meta 'ai_day' = {day, count}),
 *    4 units per cycle, 30 minutes between calls for one unit. A failed call retries the same
 *    fingerprint after 60 minutes.
 */

const crypto = require('crypto');
const SRC = require('./sources');

const AI_V = 1;
const MIN = 60 * 1000;
const PER_CYCLE = 4;
const UNIT_GAP_MS = 30 * MIN;
const FALLBACK_RETRY_MS = 60 * MIN;
const MAX_NOTES = 6;
const NOTE_CHARS = 600;
const SITUATION_WORDS = 60;
const NOTE_WORDS = 55;
const TIMEOUT_MS = 45000;

function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }
function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _one(s) { return _s(s).replace(/\s+/g, ' ').trim(); }
function _words(s) { const t = _one(s); return t ? t.split(' ').length : 0; }

/**
 * inputOf(unitId, status, events, prev) -> { sentences, header, notes: [{ key, eventId, text }], fp }.
 * A note already condensed by an earlier call (context_method 'ai') keeps its original clip text
 * (evidence.text, else the source text stored with that call in prev.noteSrc), so the condensation
 * itself never changes the fingerprint.
 */
function inputOf(unitId, status, events, prev) {
  const st = _isObj(status) ? status : {};
  const src = prev && _isObj(prev.noteSrc) ? prev.noteSrc : {};
  const sentences = _one(st.situation && st.situation.text);
  const header = [st.topLine, st.lines && st.lines.header].map(_one).filter(Boolean).join(' | ');
  const textOf = (e) => _one((e.evidence && e.evidence.text) || (e.contextMethod === 'clip' ? e.context : src[e.eventId]));
  const notes = (Array.isArray(events) ? events : [])
    .filter((e) => e && !e.hidden && e.kind === 'dealer_replied' && (e.contextMethod === 'clip' || e.contextMethod === 'ai'))
    .sort((a, b) => b.at - a.at).slice(0, MAX_NOTES)
    .map((e, i) => ({ key: 'n' + (i + 1), eventId: e.eventId, text: SRC.redact(textOf(e)).slice(0, NOTE_CHARS) }))
    .filter((n) => n.text);
  const noteSig = notes.map((n) => n.eventId + ':' + sha1(n.text)).sort().join(',');
  const fp = sha1([AI_V, unitId, st.episodeId || '', sentences, noteSig].join('|'));
  return { sentences, header, notes, fp };
}

/** promptOf(input) -> the reason() prompt (strict JSON). */
function promptOf(inp) {
  const lines = [
    'You write a short status for a fleet operations team about one truck repair case.',
    'Use ONLY the facts below. Do not add any date, number, name, company or id that is not in the facts. No personal names, no dollar amounts.',
    'Return STRICT JSON ONLY: {"situation": "<2-3 sentences, at most ' + SITUATION_WORDS + ' words>", "notes": {"n1": "<one note condensed, at most ' + NOTE_WORDS + ' words>"}}',
    'FACTS:',
    'Header: ' + inp.header,
    'Situation: ' + inp.sentences,
  ];
  if (inp.notes.length) {
    lines.push('Dealer notes:');
    for (const n of inp.notes) lines.push(n.key + ': ' + n.text);
  }
  return lines.join('\n');
}

/** gateText(out, input, maxWords) -> the accepted text, or null when the field must fall back. */
function gateText(out, input, maxWords) {
  const t = _one(out);
  if (!t || _words(t) > maxWords) return null;
  const src = _s(input);
  const low = src.toLowerCase();
  for (const m of t.match(/\d+(?:[/.:-]\d+)*/g) || []) if (!src.includes(m)) return null;
  for (const m of t.matchAll(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/g)) {
    const run = m[0].toLowerCase();
    if (low.includes(run)) continue;
    const before = t.slice(0, m.index);
    // A sentence-initial word is capitalised by position only: then the rest of the run must be in the input.
    const initial = !before.trim() || /[.!?:]\s*$/.test(before);
    if (!(initial && low.includes(run.replace(/^\S+\s+/, '')))) return null;
  }
  for (const m of t.match(/\b[A-Z]{3,}\b/g) || []) if (!low.includes(m.toLowerCase())) return null;
  return SRC.redact(t);
}

function _localDay(ms) { return SRC.localYmd(ms); }
function _dayCounter(S, now) {
  let v = null;
  try { v = JSON.parse(S.getMeta('ai_day') || 'null'); } catch (_) { v = null; }
  const day = _localDay(now);
  return v && v.day === day ? { day, count: Number(v.count) || 0, capLogged: !!v.capLogged } : { day, count: 0, capLogged: false };
}

/**
 * run({ unitIds, now, cfg, deps }) -> { considered, called, reused, fallback, capped, bumped: [unitId] }
 * deps (tests): { rtStore, reason, log }
 */
async function run(x) {
  const o = x || {};
  const d = o.deps || {};
  const out = { considered: 0, called: 0, reused: 0, fallback: 0, capped: 0, bumped: [] };
  const S = d.rtStore || require('./store');
  if (!S.ready()) return out;
  const cfg = o.cfg || require('./config').load();
  if (!cfg.ai || !cfg.ai.enabled) return out;
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const log = d.log || (() => { try { return require('../utils/logger')('repair-timeline'); } catch (_) { return { info() {}, warn() {}, debug() {} }; } })();
  const cands = [];
  for (const unitId of Array.isArray(o.unitIds) ? o.unitIds : []) {
    const st = S.getUnitState(unitId);
    const status = st && st.status;
    if (!status || !status.episodeId || status.closedAt) continue;
    out.considered += 1;
    const inp = inputOf(unitId, status, S.eventsOfEpisode(unitId, status.episodeId), st.situation);
    if (!inp.sentences) continue;
    const sit = _isObj(st.situation) ? st.situation : {};
    if (sit.fp === inp.fp && (sit.method === 'ai' || !(Number.isFinite(sit.retryAt) && now >= sit.retryAt))) { out.reused += 1; continue; }
    if (Number.isFinite(sit.lastCallAt) && now - sit.lastCallAt < UNIT_GAP_MS) continue;
    cands.push({ unitId, inp, sit, builtAt: st.builtAt || 0 });
  }
  cands.sort((a, b) => b.builtAt - a.builtAt);              // newest change first
  const counter = _dayCounter(S, now);
  const reason = d.reason || ((opts) => require('../orcha/reason').reason(opts));
  for (const c of cands) {
    if (out.called >= PER_CYCLE) break;
    if (counter.count >= cfg.ai.dailyMax) {
      out.capped += 1;
      if (!counter.capLogged) {
        counter.capLogged = true;
        try { S.setMeta('ai_day', JSON.stringify(counter)); } catch (_) {}
        try { log.info('[rt] AI daily cap reached (' + cfg.ai.dailyMax + '); deterministic text until tomorrow'); } catch (_) {}
      }
      continue;
    }
    counter.count += 1;
    try { S.setMeta('ai_day', JSON.stringify(counter)); } catch (_) {}
    out.called += 1;
    const prompt = promptOf(c.inp);
    let r = null;
    try { r = await reason({ prompt, label: 'repair_timeline', source: 'repair_timeline', priority: 'low', timeoutMs: TIMEOUT_MS }); } catch (e) { r = { ok: false, error: e && e.message }; }
    const input = [c.inp.header, c.inp.sentences].concat(c.inp.notes.map((n) => n.text)).join('\n');
    const data = r && r.ok && _isObj(r.data) ? r.data : null;
    const situation = data && typeof data.situation === 'string' ? gateText(data.situation, input, SITUATION_WORDS) : null;
    const notesOut = {};
    if (data && _isObj(data.notes)) {
      for (const n of c.inp.notes) {
        const v = data.notes[n.key];
        if (typeof v !== 'string') continue;
        const g = gateText(v, n.text, NOTE_WORDS);
        if (g) notesOut[n.eventId] = g;
      }
    }
    if (!data) { try { log.warn('[rt] AI summary ' + c.unitId + ' failed: ' + ((r && r.error) || 'no data')); } catch (_) {} }
    let changed = false;
    try {
      S.tx(() => {
        for (const [eventId, text] of Object.entries(notesOut)) if (S.setEventAiContext(eventId, text, now)) changed = true;
        S.setSituationState(c.unitId, {
          v: AI_V, fp: c.inp.fp, method: situation ? 'ai' : 'fallback', text: situation, basis: c.inp.sentences,
          at: now, lastCallAt: now, retryAt: data ? null : now + FALLBACK_RETRY_MS,
          noteSrc: Object.fromEntries(c.inp.notes.map((n) => [n.eventId, n.text])),
          // Quick verify metadata for the badge (only present when the answer was verified).
          ...(situation && r && r.verify ? { verify: { id: r.verify.id, badge: r.verify.badge, verdict: r.verify.verdict } } : {}),
        }, now);
        if (situation && c.sit.text !== situation) changed = true;
        if (changed) S.bumpRev(c.unitId, now);
      });
    } catch (e) { try { log.warn('[rt] AI summary store ' + c.unitId + ': ' + e.message); } catch (_) {} }
    if (!situation) out.fallback += 1;
    if (changed) out.bumped.push(c.unitId);
  }
  return out;
}

/** situationFor(status, situationState) -> the situation to display: AI text only while its basis is current. */
function situationFor(status, sit) {
  const det = status && status.situation ? status.situation : null;
  if (det && _isObj(sit) && sit.method === 'ai' && sit.text && sit.basis === _one(det.text)) return sit.verify ? { method: 'ai', text: sit.text, verify: sit.verify } : { method: 'ai', text: sit.text };
  return det;
}

module.exports = { run, inputOf, promptOf, gateText, situationFor, AI_V, PER_CYCLE, UNIT_GAP_MS, FALLBACK_RETRY_MS };
