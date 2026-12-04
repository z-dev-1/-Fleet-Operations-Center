/**
 * contact-book-dealers-logic.js: pure view model + HTML string builders for the Dealers tab.
 * No DOM, no IPC. Every untrusted string goes through the single esc() below. Dealer data comes from
 * main (dealers:search / pick-for-unit / ticket-preview), which already validated and capped it.
 */

export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export const NETWORKS = ['volvo', 'paccar', 'dtna', 'independent'];
export const NETWORK_LABEL = { volvo: 'Volvo', paccar: 'PACCAR', dtna: 'DTNA', independent: 'Independent' };

export function defaultState() {
  return {
    mode: 'unit', unitId: '', siteCode: '', address: '', unitType: null,
    show: 'eligible', radiusMi: 60, networks: [], reach: false, mobile: false, cng: false, hideFull: false,
    selectedKey: '', overrides: {},
  };
}

/** The dealers:search query for the current state, or null when the origin input is still empty. */
export function buildQuery(s) {
  const filters = {
    show: s.show === 'all' ? 'all' : 'eligible',
    radiusMi: Math.max(10, Math.min(150, Math.round(Number(s.radiusMi) || 60))),
    networks: (s.networks || []).filter((n) => NETWORKS.includes(n)),
    reach: !!s.reach, mobile: !!s.mobile, cng: !!s.cng, hideFull: !!s.hideFull,
  };
  const q = { mode: s.mode, filters };
  if (s.unitType) q.unitType = s.unitType;
  if (s.mode === 'unit') { if (!s.unitId) return null; q.unitId = s.unitId; }
  else if (s.mode === 'site') { if (!s.siteCode) return null; q.siteCode = s.siteCode; }
  else if (s.mode === 'address') { if (!s.address || s.address.trim().length < 3) return null; q.address = s.address.trim(); }
  else return null;
  return q;
}

function _ago(iso, nowMs) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round(((nowMs || Date.now()) - t) / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60);
  return h < 48 ? h + ' h ago' : Math.round(h / 24) + ' d ago';
}

export function liveLine(meta, nowMs) {
  if (!meta || meta.ok === false) return { text: 'Dealer data not loaded yet', offline: false, ok: false };
  const upd = meta.dealersUpdated ? 'dealers updated ' + meta.dealersUpdated : 'dealers updated unknown';
  const counts = meta.countsAvailable ? 'counts ' + (meta.countsUpdated || 'ok') : 'counts unavailable';
  const fetched = meta.fetchedAt ? 'fetched ' + _ago(meta.fetchedAt, nowMs) : '';
  if (meta.offline) return { text: 'offline copy from ' + (meta.fetchedAt || meta.dealersUpdated || 'unknown'), offline: true, ok: true };
  return { text: [upd, counts, fetched].filter(Boolean).join(' \u00b7 '), offline: false, ok: true };
}

const EXCLUDED_LABEL = {
  off: 'Turned off by you', dnu: 'Marked Do not use',
};

/** Badges for one card, in display order. */
export function badgesOf(card, ctx) {
  const c = ctx || {};
  const out = [];
  if (card.isNearest) out.push({ cls: 'nearest', text: 'NEAREST' });
  if (card.prefLabel) out.push({ cls: 'pref', text: card.prefLabel });
  if (card.full) out.push({ cls: 'full', text: 'FULL' });
  if (card.networkMatch && card.network && card.network !== 'independent') out.push({ cls: 'net', text: (NETWORK_LABEL[card.network] || card.network).toUpperCase() + ' NETWORK' });
  if (c.autoPickKey && c.autoPickKey === card.key) out.push({ cls: 'autopick', text: '\ud83e\udd16 AUTOPILOT PICK' });
  if (c.overrideKey && c.overrideKey === card.key) out.push({ cls: 'yourpick', text: 'YOUR PICK' });
  if (card.flag && card.flag.st === 'last') out.push({ cls: 'last', text: 'LAST RESORT' });
  if (card.flag && card.flag.st === 'dnu') out.push({ cls: 'dnu', text: 'DO NOT USE' });
  if (card.flag && card.flag.on === false) out.push({ cls: 'off', text: 'OFF' });
  if (card.flag && card.flag.stars) out.push({ cls: 'stars', text: '\u2605'.repeat(Math.max(1, Math.min(5, card.flag.stars))) });
  return out;
}

export function starsHtml(n) {
  let h = '';
  for (let i = 1; i <= 5; i++) {
    h += '<button class="cbd-star' + (n >= i ? ' on' : '') + '" data-action="flag-stars" data-stars="' + i + '" title="' + i + ' star' + (i > 1 ? 's' : '') + '">\u2605</button>';
  }
  return h;
}

export function cardHtml(card, ctx) {
  const c = ctx || {};
  const f = card.flag || { on: true, st: 'normal', stars: null, note: '' };
  const badges = badgesOf(card, c).map((b) => '<span class="cbd-badge cbd-badge--' + esc(b.cls) + '">' + esc(b.text) + '</span>').join(' ');
  const selected = c.selectedKey === card.key;
  const miles = card.miles == null ? '?' : String(card.miles);
  const open = card.openUnits == null ? 'open units unknown' : card.openUnits + ' open unit' + (card.openUnits === 1 ? '' : 's');
  const tags = (card.tags || []).map((t) => '<span class="cbd-tag">' + esc(t) + '</span>').join('');
  const phone = (card.phones && card.phones[0]) || null;
  const tel = phone && phone.tel ? phone.tel : '';
  const seg = (v, label) => '<button class="cbd-seg' + (f.st === v ? ' on' : '') + '" data-action="flag-st" data-st="' + v + '">' + label + '</button>';
  const isMine = c.overrideKey === card.key;
  return '<div class="cbd-card' + (selected ? ' selected' : '') + (card.excludedWhy ? ' excluded' : '') + (card.full ? ' full' : '') + '" data-key="' + esc(card.key) + '" data-name="' + esc(card.name) + '" data-on="' + (f.on !== false) + '" data-stars="' + esc(f.stars || 0) + '">' +
    '<div class="cbd-miles"><b>' + esc(miles) + '</b><span>mi</span></div>' +
    '<div class="cbd-body">' +
      '<div class="cbd-name">' + esc(card.name) + ' ' + badges + '</div>' +
      (card.excludedWhy ? '<div class="cbd-why">' + esc(card.excludedWhy) + '</div>' : '') +
      '<div class="cbd-addr">' + esc([card.address, card.city, card.state].filter(Boolean).join(', ')) + '</div>' +
      (card.hours ? '<div class="cbd-meta">\ud83d\udd50 ' + esc(card.hours) + '</div>' : '') +
      ((card.unitTypes || []).length ? '<div class="cbd-meta">Unit types: ' + esc(card.unitTypes.join(', ')) + '</div>' : '') +
      '<div class="cbd-meta">\ud83d\udd17 ' + esc(card.routeText || '') + ' \u00b7 ' + esc(open) + '</div>' +
      (tags ? '<div class="cbd-tags">' + tags + '</div>' : '') +
      '<div class="cbd-flags">' +
        '<button class="cbd-switch' + (f.on !== false ? ' on' : '') + '" data-action="flag-on" role="switch" aria-checked="' + (f.on !== false) + '">' + (f.on !== false ? 'On' : 'Off') + '</button>' +
        seg('normal', 'Normal') + seg('last', 'Last') + seg('dnu', 'Do not use') +
        '<span class="cbd-stars">' + starsHtml(f.stars || 0) + '</span>' +
        '<input class="cbd-note" data-action="flag-note" maxlength="200" placeholder="Note" value="' + esc(f.note || '') + '" />' +
      '</div>' +
      '<div class="cbd-actions">' +
        (c.mode === 'unit' && c.unitId ? '<button class="cbd-btn' + (isMine ? ' on' : '') + '" data-action="make-pick">' + (isMine ? 'Clear my pick' : 'Make my pick') + '</button>' : '') +
        (tel ? '<a class="cbd-btn" data-action="call" href="tel:' + esc(tel) + '">Call</a>' : '') +
        '<button class="cbd-btn" data-action="use-tow">Use for tow</button>' +
        (c.mode === 'unit' && c.unitId ? '<button class="cbd-btn" data-action="ticket-preview">Send to MCS</button>' : '') +
      '</div>' +
    '</div></div>';
}

export function pickBoxHtml(pick, ctx) {
  const c = ctx || {};
  if (!pick) return '';
  if (pick.ok === false) return '<div class="cbd-pick cbd-pick--review">Autopilot pick unavailable (' + esc(pick.code || 'error') + ').</div>';
  const r = pick.result || {};
  const dealer = pick.dealer || null;
  const head = pick.status === 'picked' && dealer
    ? 'Autopilot pick for ' + esc(c.unitId) + ' \u2192 ' + esc(dealer.name)
    : 'Autopilot pick for ' + esc(c.unitId) + ' \u2192 needs review';
  const steps = (r.steps || []).map((x) => '<li>' + esc(x) + '</li>').join('');
  const skipped = (r.skipped || []).map((x) => '<li>' + esc(typeof x === 'string' ? x : (x && (x.text || x.reason || x.name)) || '') + '</li>').join('');
  return '<div class="cbd-pick cbd-pick--' + (pick.status === 'picked' ? 'picked' : 'review') + '">' +
    '<div class="cbd-pick-head">\ud83e\udd16 ' + head + '</div>' +
    (steps || skipped ? '<ul class="cbd-steps">' + steps + skipped + '</ul>' : '') +
    (pick.reason ? '<div class="cbd-reason">\ud83d\udcdd Reason (shown here and on the Approve card; not sent in the DM): ' + esc(pick.reason) + '</div>' : '') +
    ((pick.notes || []).length ? '<ul class="cbd-notes">' + pick.notes.map((n) => '<li>' + esc(n) + '</li>').join('') + '</ul>' : '') +
    '<div class="cbd-pick-actions">' +
      '<button class="cbd-btn" data-action="ticket-preview">\ud83c\udfab Preview the Slack ticket</button>' +
      (c.stored ? '<button class="cbd-btn" data-action="recompute">\u21bb Recompute</button>' : '') +
    '</div>' +
    (c.approveNote ? '<div class="cbd-approve-note">\u23f8 Approve mode: autopilot built this ticket and is waiting for you on the Autopilot card</div>' : '') +
  '</div>';
}

/** Ticket preview from main (head/text/fallbackText/blocks): rendered as text only, never sent from here. */
export function ticketPreviewHtml(p) {
  if (!p) return '';
  if (p.ok === false) return '<div class="cbd-ticket cbd-ticket--err">Ticket preview failed (' + esc(p.code || 'error') + ').</div>';
  const label = p.transient ? 'Preview only: not staged, nothing will be sent' : (p.stale ? 'Stored ticket (older than the pick age limit)' : 'Stored ticket');
  const blocks = (p.blocks || []).map((b) => {
    if (!b || typeof b !== 'object') return '';
    const t = b.text && b.text.text ? b.text.text : '';
    const fields = (b.fields || []).map((f) => '<div class="cbd-tf">' + esc(f && f.text) + '</div>').join('');
    const ctxs = (b.elements || []).map((e) => '<div class="cbd-tc">' + esc(e && e.text) + '</div>').join('');
    return '<div class="cbd-tb cbd-tb--' + esc(b.type || '') + '">' + (t ? '<div>' + esc(t) + '</div>' : '') + fields + ctxs + '</div>';
  }).join('');
  return '<div class="cbd-ticket">' +
    '<div class="cbd-ticket-label' + (p.transient ? ' transient' : '') + '">' + esc(label) + '</div>' +
    '<div class="cbd-ticket-head">' + esc(p.head || '') + '</div>' + blocks +
    '<div class="cbd-ticket-actions"><button class="cbd-btn" data-action="ticket-copy">Copy</button><button class="cbd-btn" data-action="ticket-close">Close</button></div>' +
  '</div>';
}

export function siteHintHtml(origin) {
  if (!origin) return '';
  if (origin.how === 'locator') return '<div class="cbd-hint ok">In the dealer locator</div>';
  if (origin.how === 'geocode' || origin.how === 'address') return '<div class="cbd-hint warn">Using the site address / city fallback</div>';
  if (origin.how === 'none') return '<div class="cbd-hint warn">No address yet <button class="cbd-link" data-action="edit-site">Edit</button></div>';
  return '';
}

export function leftRailHtml(s, units, sites, flagSummary) {
  const seg = (v, label) => '<button class="cbd-seg' + (s.mode === v ? ' on' : '') + '" data-action="mode" data-mode="' + v + '">' + label + '</button>';
  const chip = (act, key, label, on) => '<button class="cbd-chip' + (on ? ' on' : '') + '" data-action="' + act + '" data-key="' + esc(key) + '">' + esc(label) + '</button>';
  const unitOpts = '<option value="">Pick a down unit\u2026</option>' + (units || []).map((u) => {
    const fuel = u.fuel && u.fuel.value === 'cng' ? '\u26fd CNG \u00b7 from ' + (u.fuel.source || 'AAP')
      : u.fuel && u.fuel.value === 'diesel' ? 'Diesel \u00b7 from ' + (u.fuel.source || 'VIN') : 'fuel unknown';
    return '<option value="' + esc(u.id) + '"' + (s.unitId === u.id ? ' selected' : '') + '>' + esc(u.id + ' \u00b7 ' + (u.make || '') + ' ' + (u.type || '') + ' \u00b7 ' + (u.site || '') + ' \u00b7 ' + fuel) + '</option>';
  }).join('');
  const siteOpts = '<option value="">Pick a site\u2026</option>' + (sites || []).map((x) => '<option value="' + esc(x.code) + '"' + (s.siteCode === x.code ? ' selected' : '') + '>' + esc(x.code) + '</option>').join('');
  const input = s.mode === 'unit' ? '<select class="cbd-input" data-action="unit-select">' + unitOpts + '</select>'
    : s.mode === 'site' ? '<select class="cbd-input" data-action="site-select">' + siteOpts + '</select>'
      : '<input class="cbd-input" data-action="address-input" placeholder="Street, city, state" value="' + esc(s.address) + '" /><button class="cbd-btn" data-action="address-go">Search</button>';
  const typeSeg = ['tractor', 'trailer', 'hostler'].map((t) => '<button class="cbd-seg' + (s.unitType === t ? ' on' : '') + '" data-action="unit-type" data-type="' + t + '">' + t + '</button>').join('');
  return '<div class="cbd-rail">' +
    '<div class="cbd-label">Find dealers near</div>' +
    '<div class="cbd-segs">' + seg('unit', '\ud83d\ude9b Unit') + seg('site', '\ud83d\udccd Site') + seg('address', 'Address') + '</div>' + input +
    '<div class="cbd-label">Unit type</div><div class="cbd-segs">' + typeSeg + '</div>' +
    '<div class="cbd-label">Show</div><div class="cbd-segs">' +
      '<button class="cbd-seg' + (s.show !== 'all' ? ' on' : '') + '" data-action="show" data-show="eligible">Eligible dealers + ones you flagged</button>' +
      '<button class="cbd-seg' + (s.show === 'all' ? ' on' : '') + '" data-action="show" data-show="all">All nearby dealers</button></div>' +
    '<div class="cbd-chips">' + chip('toggle', 'reach', 'Integrated', s.reach) + chip('toggle', 'mobile', 'Mobile', s.mobile) + chip('toggle', 'cng', 'CNG', s.cng) + chip('toggle', 'hideFull', 'Hide full', s.hideFull) + '</div>' +
    '<div class="cbd-chips">' + NETWORKS.map((n) => chip('network', n, NETWORK_LABEL[n], (s.networks || []).includes(n))).join('') + '</div>' +
    '<div class="cbd-label">Radius <b>' + esc(s.radiusMi) + ' mi</b></div>' +
    '<input type="range" min="10" max="150" step="5" data-action="radius" value="' + esc(s.radiusMi) + '" />' +
    '<div class="cbd-flagsum">' + esc(flagSummary || '') + '</div>' +
    '<div class="cbd-legend">Pins: purple autopilot pick \u00b7 green eligible \u00b7 red full \u00b7 grey off / do not use \u00b7 blue other</div>' +
  '</div>';
}

export function flagSummaryText(flags) {
  const list = Object.values(flags || {});
  if (!list.length) return 'No dealer flags yet';
  const n = (f) => list.filter(f).length;
  return 'Your dealer flags: ' + n((f) => f.on === false) + ' off \u00b7 ' + n((f) => f.st === 'dnu') + ' do not use \u00b7 ' + n((f) => f.st === 'last') + ' last resort \u00b7 ' + n((f) => f.stars) + ' rated';
}

/** Up to 40 pins for the map, with the colour class from the card state. */
export function mapPins(cards, ctx) {
  const c = ctx || {};
  const pins = [];
  for (const card of (cards || [])) {
    if (pins.length >= 40) break;
    if (!card.geo || card.geo.length !== 2) continue;
    let kind = 'other';
    if (c.autoPickKey === card.key) kind = 'autopick';
    else if (card.excludedWhy || (card.flag && (card.flag.on === false || card.flag.st === 'dnu'))) kind = 'off';
    else if (card.full) kind = 'full';
    else kind = 'eligible';
    pins.push({ key: card.key, name: card.name, lat: card.geo[0], lng: card.geo[1], kind });
  }
  return pins;
}

export const PIN_COLOR = { autopick: '#8957e5', eligible: '#3fb950', full: '#f85149', off: '#8b949e', other: '#58a6ff' };

export function mapFallbackHtml() {
  return '<div class="cbd-map-fallback">The map needs an internet connection</div>';
}

export function resultsHtml(result, ctx) {
  const c = ctx || {};
  if (!result) return '<div class="cbd-empty">Choose where to look and the nearest dealers show here.</div>';
  if (result.ok === false) {
    const msg = { NO_DATA: 'No dealer data yet. Refresh to load the locator.', UNIT_NOT_FOUND: 'That unit is not in the fleet data.', NO_ORIGIN: 'No location for that origin yet.' }[result.code]
      || 'Could not search (' + (result.code || 'error') + ').';
    return '<div class="cbd-empty">' + esc(msg) + '</div>';
  }
  const banner = (result.onsite || []).length ? '<div class="cbd-onsite">On-site vendor: ' + (result.onsite || []).map(esc).join(', ') + '</div>' : '';
  const cards = result.dealers || [];
  const origin = result.origin || {};
  const originLine = origin.label ? '<div class="cbd-originline">' + esc(origin.label) + (result.unit ? ' \u00b7 ' + esc((result.unit.make || '') + ' ' + (result.unit.type || '')) : '') + '</div>' : '';
  const header = (c.show === 'all' ? 'All nearby dealers' : 'Eligible dealers + ones you flagged') + ' \u00b7 nearest first \u00b7 full = 4+ open';
  const body = cards.length ? cards.map((x) => cardHtml(x, c)).join('') : '<div class="cbd-empty">No dealers match these filters inside the radius.</div>';
  return banner + originLine + siteHintHtml(origin) + '<div class="cbd-resheader">' + esc(header) + '</div>' + body;
}

export function shellHtml(parts) {
  const p = parts || {};
  const live = p.live || { text: '', offline: false };
  return '<div class="cbd">' +
    '<div class="cbd-bar"><span class="cbd-dot' + (live.offline ? ' amber' : '') + '"></span><span class="cbd-live' + (live.offline ? ' offline' : '') + '">' + esc(live.text) + '</span>' +
      '<button class="cbd-btn" data-action="refresh">Refresh</button></div>' +
    '<div class="cbd-cols">' + (p.rail || '') +
      '<div class="cbd-center">' + (p.pick || '') + (p.ticket || '') + '<div class="cbd-results">' + (p.results || '') + '</div></div>' +
      '<div class="cbd-map" id="cbd-map">' + (p.map || '') + '</div>' +
    '</div></div>';
}
