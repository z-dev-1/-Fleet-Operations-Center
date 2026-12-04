// dealer-consumers.js — pure helpers the old vendor-card consumers use now that dealers come
// from the live locator through window.dealers (DESIGN 8). No imports, no DOM: the client
// (dealer-client.js shape) is passed in so tests inject a fake.

const _up = (s) => String(s || '').trim().toUpperCase();

/**
 * The dealer for a unit as a legacy vendor-shaped record (what dealer-wo-modal always used).
 * Prefers the stored pick of a pending/shadow mcsBuddyEscalation follow-up for the unit, so the
 * modal shows the same dealer as the ticket; otherwise the live pick. Never throws.
 * Returns {vendor|null, status, reason, source:'stored'|'live'|'none'}.
 */
export async function resolveDealerForUnit(client, unit, followups) {
  const none = { vendor: null, status: 'needs_review', reason: '', source: 'none' };
  try {
    const unitId = String((unit && (unit.equipmentId || unit.id)) || '');
    const site = _up(unit && unit.domicileSite);
    if (!client || !unitId) return none;
    let name = '';
    let status = '';
    let reason = '';
    let source = 'live';
    const items = Array.isArray(followups) ? followups : [];
    const fu = items.find((x) => x && x.action === 'mcsBuddyEscalation' && (x.status === 'pending' || x.status === 'shadow')
      && String(x.unit_id || x.unitId || '') === unitId);
    if (fu && fu.id) {
      const stored = await client.pickResult(fu.id);
      const snap = stored && stored.ok && stored.record && stored.record.dealerSnapshot;
      if (snap && snap.name) {
        name = snap.name;
        status = stored.record.result && stored.record.result.status;
        reason = (stored.record.result && stored.record.result.reason) || '';
        source = 'stored';
      }
    }
    if (!name) {
      const live = await client.pickForUnit(unitId);
      if (!live || live.ok === false) return none;
      status = live.status || '';
      reason = live.reason || '';
      name = (live.dealer && live.dealer.name) || '';
    }
    if (!name) return { vendor: null, status: status || 'needs_review', reason, source: 'none' };
    const r = await client.byName(name, site || undefined);
    const vendor = r && r.ok && r.dealer ? r.dealer : null;
    return { vendor, status, reason, source: vendor ? source : 'none' };
  } catch (_) {
    return none;
  }
}

/** Id stored on vendorAssignments rows for an adapter dealer ('dl:<slug>'). */
export function assignmentVendorId(vendor) {
  return vendor && vendor.id ? String(vendor.id) : '';
}

/** Miles from a site to the dealer (adapter fills mileageByDomicile), or null. */
export function towMiles(vendor, site) {
  const s = _up(site);
  const m = vendor && vendor.mileageByDomicile && s ? vendor.mileageByDomicile[s] : null;
  return m == null ? null : m;
}

/**
 * VENDOR BOOK AI context text from the already fetched legacy list (top `limit`, list order is the
 * pick order). One line per dealer; never gate codes or key locations.
 */
export function buildVendorBookText(vendors, site, limit) {
  const top = (Array.isArray(vendors) ? vendors : []).filter((v) => v && v.street).slice(0, limit || 8);
  if (!top.length) return '';
  const s = _up(site);
  const lines = top.map((v) => {
    const mi = towMiles(v, s);
    const parts = [
      v.name,
      [v.street, v.city, [v.state, v.zip].filter(Boolean).join(' ')].filter(Boolean).join(', '),
    ];
    if (mi != null) parts.push(mi + ' mi');
    if (v.reach) parts.push('Reach');
    const tags = [v.mobile ? 'mobile' : '', v.cng ? 'CNG' : ''].filter(Boolean).join('/');
    if (tags) parts.push(tags);
    if (Number.isInteger(v.openUnits)) parts.push('open ' + v.openUnits);
    if (v.stars) parts.push('\u2605' + v.stars);
    return parts.join(' \u00b7 ');
  });
  return '\nVENDOR BOOK (pick dealer by unit domicile + make; "miles" = distance from that site):\n' + lines.join('\n') + '\n';
}

/** Tow-plan dealer lookup by name: {dealer|null, ambiguous:[names]}. */
export async function lookupTowDealer(client, name, site) {
  const n = String(name || '').trim();
  if (!n || !client) return { dealer: null, ambiguous: [] };
  try {
    const r = await client.byName(n, _up(site) || undefined);
    if (!r || !r.ok) return { dealer: null, ambiguous: [] };
    return { dealer: r.dealer || null, ambiguous: Array.isArray(r.ambiguous) ? r.ambiguous : [] };
  } catch (_) {
    return { dealer: null, ambiguous: [] };
  }
}

const _FAB_STOP = new Set(['the', 'and', 'for', 'with', 'send', 'email', 'mail', 'data', 'update', 'report', 'status', 'please', 'about', 'that', 'this', 'to']);

/**
 * orcha-fab "email <name>" fallback when no contact matches: a UNIQUE dealer with a non-empty email,
 * else null. Ambiguous or emailless matches are never offered. Returns {to:{name,email}, body}|null.
 */
export async function fabDealerEmailFallback(client, words) {
  if (!client || !Array.isArray(words) || !words.length) return null;
  const sig = (arr) => arr.filter((w) => w.length >= 3 && !_FAB_STOP.has(w.toLowerCase()));
  for (let n = Math.min(words.length, 3); n >= 1; n--) {
    const q = sig(words.slice(0, n));
    if (!q.length) continue;
    let r = null;
    try { r = await client.byName(q.join(' ')); } catch (_) { r = null; }
    if (!r || !r.ok || !r.dealer) continue;
    const email = String(r.dealer.email || '').trim();
    if (!email) return null;
    return { contact: { name: r.dealer.name + ' (dealer, from the locator)', email }, body: words.slice(n).join(' ') };
  }
  return null;
}
