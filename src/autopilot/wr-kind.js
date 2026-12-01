'use strict';
/**
 * autopilot/wr-kind.js — pure classification of one Relay Garage work request (autopilot defects
 * FIX-PLAN item 1). No I/O, no requires.
 *
 * integrationOf(row) reports whether the WR's vendor is synced to its own system. It never decides
 * the follow-up route: every row with a Relay Garage WR gets a Relay Garage comment; integration
 * only says whether that comment also reaches the vendor's own system.
 */

const INTEGRATED = Object.freeze(['DIRECT', 'REACH']);
const NOT_INTEGRATED = Object.freeze(['NONE', 'VENDORUI']);

/** integrationOf(row) -> 'integrated' (Direct, Reach) | 'not_integrated' (None, VendorUi) | 'unknown'. */
function integrationOf(row) {
  const raw = row && typeof row === 'object' ? row.vendorIntegrationType : null;
  const k = typeof raw === 'string' ? raw.trim().replace(/[\s_-]/g, '').toUpperCase() : '';
  if (INTEGRATED.includes(k)) return 'integrated';
  if (NOT_INTEGRATED.includes(k)) return 'not_integrated';
  return 'unknown';
}

module.exports = { integrationOf };
