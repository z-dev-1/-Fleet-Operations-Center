'use strict';
/**
 * repair-timeline/episodes.js — one episode = one out-of-service period (design §14, D7, D8, D27, MF-10).
 * Pure: the build passes the stored episodes and the current ap_case row and applies the result.
 *
 * Start (first that applies): the current ap_case down_since (basis ap_case), else the current WR
 * `created` (wr_created), else now (observed). Never before the previous episode's close. Secondary
 * and completed WRs never move the start. A case is current when its wo_ids_json (parsed; every
 * string value, arrays included) holds row.workRequestId, or when it opened no more than 2 days
 * before the WR was created. A wo_ids_json that does not parse means "not current".
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BLIP_MS = 12 * HOUR;

function _s(v) { return v == null ? '' : String(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _pad(n) { return String(n).padStart(2, '0'); }

/** episodeIdOf(unit, openedAt) -> '<unit>:<YYYYMMDDHHmm UTC>' */
function episodeIdOf(unitId, openedAt) {
  const d = new Date(openedAt);
  return _s(unitId) + ':' + d.getUTCFullYear() + _pad(d.getUTCMonth() + 1) + _pad(d.getUTCDate()) + _pad(d.getUTCHours()) + _pad(d.getUTCMinutes());
}

function _strings(v, out) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) _strings(x, out);
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) _strings(v[k], out);
  return out;
}
/** woIdsOf(wo_ids_json) -> [string] | null (null = parse error). MF-10. */
function woIdsOf(json) {
  if (json == null || json === '') return [];
  if (typeof json !== 'string') return _strings(json, []);
  try { return _strings(JSON.parse(json), []); } catch (_) { return null; }
}
/** isCurrentCase(apCase, row) -> true when the ap_case row belongs to the current WR. */
function isCurrentCase(apCase, row) {
  if (!apCase) return false;
  const ids = woIdsOf(apCase.wo_ids_json);
  if (ids === null) return false;
  const wr = _s(row && row.workRequestId).trim();
  if (wr && ids.includes(wr)) return true;
  const created = _ms(row && row.created);
  const opened = _ms(apCase.episode_opened_at);
  return created != null && opened != null && opened >= created - 2 * DAY;
}

/** startOf({ row, apCase, now, prevClosedAt }) -> { openedAt, basis } */
function startOf(input) {
  const x = input || {};
  const now = x.now;
  let openedAt = null;
  let basis = 'observed';
  if (isCurrentCase(x.apCase, x.row)) {
    const ds = _ms(x.apCase.down_since);
    const eo = _ms(x.apCase.episode_opened_at);
    if (ds != null || eo != null) { openedAt = ds != null ? ds : eo; basis = 'ap_case'; }
  }
  if (openedAt == null) {
    const created = _ms(x.row && x.row.created);
    if (created != null && created <= now) { openedAt = created; basis = 'wr_created'; }
  }
  if (openedAt == null) { openedAt = now; basis = 'observed'; }
  if (Number.isFinite(x.prevClosedAt) && openedAt < x.prevClosedAt) openedAt = x.prevClosedAt;
  return { openedAt, basis };
}

/**
 * plan({ unitId, row, isDown, episodes (newest first), apCase, now })
 *   -> { episode, action: 'none'|'open'|'close'|'reopen', events: [candidate seeds], blip: bool }
 * `episode` is the episode the build works on (open, or just closed by this build), or null.
 */
function plan(input) {
  const x = input || {};
  const now = x.now;
  const eps = Array.isArray(x.episodes) ? x.episodes : [];
  const open = eps.find((e) => e.closedAt == null) || null;
  const last = eps[0] || null;
  const events = [];
  if (x.isDown) {
    if (open) return { episode: open, action: 'none', events, blip: false };
    if (last && last.closedAt != null && now - last.closedAt <= BLIP_MS) {
      const ep = Object.assign({}, last, { closedAt: null, closedBasis: null, reopenCount: (last.reopenCount || 0) + 1 });
      events.push({ kind: 'lifecycle_blip', at: last.closedAt, sourceRef: 'blip:' + last.closedAt });
      return { episode: ep, action: 'reopen', events, blip: true };
    }
    const st = startOf({ row: x.row, apCase: x.apCase, now, prevClosedAt: last ? last.closedAt : null });
    const ep = {
      episodeId: episodeIdOf(x.unitId, st.openedAt), unitId: _s(x.unitId), openedAt: st.openedAt, openedBasis: st.basis,
      closedAt: null, closedBasis: null, reopenCount: 0,
    };
    events.push({ kind: 'lifecycle_oos', at: st.openedAt, sourceRef: 'oos:' + ep.episodeId });
    return { episode: ep, action: 'open', events, blip: false };
  }
  if (open) {
    const ep = Object.assign({}, open, { closedAt: now, closedBasis: 'observed_active' });
    events.push({ kind: 'lifecycle_active', at: now, sourceRef: 'active:' + open.episodeId, days: Math.floor((now - open.openedAt) / DAY) });
    return { episode: ep, action: 'close', events, blip: false };
  }
  return { episode: null, action: 'none', events, blip: false };
}

/** currentEpisode(episodes, now) -> the open episode, else one closed less than 24 h ago, else null. */
function currentEpisode(episodes, now) {
  const eps = Array.isArray(episodes) ? episodes : [];
  const open = eps.find((e) => e.closedAt == null);
  if (open) return open;
  const recent = eps.find((e) => e.closedAt != null && now - e.closedAt < DAY);
  return recent || null;
}

module.exports = { BLIP_MS, episodeIdOf, woIdsOf, isCurrentCase, startOf, plan, currentEpisode };
