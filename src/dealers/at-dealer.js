'use strict';
/**
 * dealers/at-dealer.js — units already at a dealer get no ticket (DESIGN 9.1a, TASK v4.6, A18). Pure.
 *
 *   atDealer(row, deps) -> {atDealer:boolean, why:'oem-route'|'dealer-wr'|'rg-stage'|null}
 *
 * deps.kindOf defaults to the pure src/autopilot/wr-kind kindOf (lazy, so the module has no load-time require).
 * First match wins: (1) a dealer/OEM route vendor string, (2) the primary WR is of kind dealer, (3) an RG/offsite event
 * with a stage in arrival, diagnosis, approval, repair, ready.
 */

const OEM_RE = /\b(asist|paccar|daimler|dtna|oem)\b/i;
const STAGES = new Set(['arrival', 'diagnosis', 'approval', 'repair', 'ready']);

function _s(v) { return v == null ? '' : String(v); }

function atDealer(row, deps) {
  const r = row && typeof row === 'object' ? row : {};
  const d = deps || {};
  if (OEM_RE.test(_s(r.vendor))) return { atDealer: true, why: 'oem-route' };
  let kindOf = d.kindOf;
  if (typeof kindOf !== 'function') { try { kindOf = require('../autopilot/wr-kind').kindOf; } catch (_) { kindOf = null; } }
  let kind = '';
  try { kind = kindOf ? kindOf(r) : ''; } catch (_) { kind = ''; }
  if (kind === 'dealer') return { atDealer: true, why: 'dealer-wr' };
  const event = _s(r.offsiteShopEventUrl).trim() || _s(r.savedOffsiteUrl).trim();
  if (event && STAGES.has(_s(r.offsiteStage).trim().toLowerCase())) return { atDealer: true, why: 'rg-stage' };
  return { atDealer: false, why: null };
}

module.exports = { atDealer, OEM_RE, STAGES };
