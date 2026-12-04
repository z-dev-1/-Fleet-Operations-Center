'use strict';
/**
 * dealers/ticket.js — the DEALER WO REQUEST Slack ticket for an mcsBuddyEscalation follow-up (DESIGN 9, TASK layouts v4 to
 * v4.7). PURE: no requires, no IO, no clock, never fetches. Preview and send both call it on the same facts.
 *
 *   buildTicket(tf) -> { head, text, fallbackText, blocks }
 *   pickLine(record) -> '🤖 Autopilot pick: …' | '🤖 Autopilot: needs review: …'
 *   LOCATOR_PAGE_URL, DM_TEXT_MAX, headOf(tf)
 *
 * tf (assembled by ticket-facts.js):
 *   { unit, site, vin, fuel, make, bodyType,
 *     issue: { summary, quote, vendor, codes[] },
 *     wo: { vendor, ro, wrId, trigger, triggerDate },
 *     rgUrl, serviceUrl, down: { duration, reason }, drivableLabel, ready: 'Yes'|'No',
 *     dealer: { name, pref, open, address, city, state, phone, hours, poc, tags[], franchise, allMakes, integrated, routeShort } | null,
 *     reviewReason, loc: { kind:'yard'|'offsite', geofence, address, city, gps:{lat,lng}|null, name },
 *     gate, keys, partner: { scac, name, phone, tel } , pick: <stored pick record> | null }
 * The gate code, keys and partner phone appear only here (DESIGN 9.7).
 */

const LOCATOR_PAGE_URL = 'https://d8k3pklqid03v.cloudfront.net/';
const DM_TEXT_MAX = 1800;
const SEP = '  \u00B7  ';
const NA = '\u2014';
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/g;
const ELLIPSIS = '\u2026';
const MAPS = 'https://www.google.com/maps/search/?api=1&query=';
const FAULT_RE = /\b(SPN\s*\d{1,6}(?:\s*FMI\s*\d{1,2})?|[PUCB][0-9A-F]{4})\b/g;

function _s(v) { return v == null ? '' : String(v); }
function _one(v) { return _s(v).replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim(); }
function _clip(s, max) { const t = _s(s); return t.length > max ? t.slice(0, Math.max(0, max - 1)).trimEnd() + ELLIPSIS : t; }
/** One line, clipped, Slack-escaped (no mention, link or channel ping from dealer or vendor text). */
function _esc(s) { return _s(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function _t(s, max) { return _esc(_clip(_one(s), max)); }
function _https(u, max) {
  const s = _s(u).trim();
  if (!s || s.length > (max || 2000) || /[\s"'<>|]/.test(s)) return null;
  try { return new URL(s).protocol === 'https:' ? s : null; } catch (_) { return null; }
}
function _num(n) { return Number.isFinite(n) ? n : null; }
function _stars(n) { return '\u2605'.repeat(n); }
function _mi(n) { return (Math.round(n * 10) / 10).toFixed(1); }

/** Fault codes found in the issue texts (unique, at most 6). */
function faultCodesOf(...texts) {
  const out = [];
  for (const t of texts) {
    for (const m of _s(t).matchAll(FAULT_RE)) {
      const c = m[1].replace(/\s+/g, ' ').toUpperCase();
      if (!out.includes(c)) out.push(c);
      if (out.length >= 6) return out;
    }
  }
  return out;
}

// ── header, text ──────────────────────────────────────────────────────────
function headOf(tf) {
  const f = tf || {};
  const make = _one(f.make).toUpperCase();
  const body = _one(f.bodyType);
  const unit = _one(f.unit);
  const site = _one(f.site) || 'unknown';
  const vin = _one(f.vin) || 'VIN unknown';
  const fuel = _one(f.fuel) || 'fuel unknown';
  const build = (bodyMax, makeMax, withVin) => {
    const ident = ['\u26FD ' + fuel, _clip(make, makeMax), _clip(body, bodyMax)].filter(Boolean).join(' ');
    return ['Dealer WO REQUEST', ident, unit, site, withVin ? vin : ''].filter(Boolean).join(' \u00B7 ');
  };
  for (const [b, m, v] of [[999, 999, true], [20, 999, true], [20, 16, true], [20, 16, false]]) {
    const h = build(b, m, v);
    if (h.length <= 150) return h;
  }
  return _clip(build(20, 16, false), 150);
}

function _dealerName(tf) { return tf.dealer && _one(tf.dealer.name) ? _clip(_one(tf.dealer.name), 80) : ''; }
function textOf(tf, head) {
  const n = _dealerName(tf);
  return _clip(_esc(head) + ' \u2192 ' + (n ? _esc(n) : 'needs review: choose the dealer'), 300);
}

// ── pick line (9.2b) ───────────────────────────────────────────────────────
function _othr(o) {
  const x = o && typeof o === 'object' ? o : {};
  const name = _clip(_one(x.name), 40);
  const mi = _num(x.miles) != null ? _mi(x.miles) : '?';
  const n = _num(x.open) != null ? x.open : 'n/a';
  const st = Number.isInteger(x.stars) && x.stars >= 1 && x.stars <= 5 ? _stars(x.stars) : '\u2605\u2605\u2605 (unrated)';
  return { name, mi, n, stars: st };
}
function _starsOfRecord(record) {
  const s = record && record.result ? record.result.stars : null;
  return Number.isInteger(s) && s >= 1 && s <= 5 && record.rated !== false ? _stars(s) : '\u2605\u2605\u2605 (unrated)';
}

/** The comparison of the closed set (first match wins). Built from the stored structured fields only, never the stored reason string. */
function _comparison(record) {
  const r = record.result || {};
  if (record.override) return 'your pick';
  if (record.namedByNotes) return 'named in vendor notes';
  const sw = r.swappedFrom ? _othr(r.swappedFrom) : null;
  if (sw && r.decidedBy === 'load') return 'closest ' + sw.name + ' (' + sw.mi + ' mi) has ' + sw.n + ' open';
  if (sw && r.decidedBy === 'rating') return 'closest ' + sw.name + ' (' + sw.mi + ' mi) rated ' + sw.stars;
  if (sw && r.decidedBy === 'both') return 'closest ' + sw.name + ' (' + sw.mi + ' mi) has ' + sw.n + ' open and is rated ' + sw.stars;
  if (r.tieBreak && r.tiedWith) { const t = _othr(r.tiedWith); return 'tie with ' + t.name + ' (' + t.mi + ' mi, ' + t.n + ' open, ' + t.stars + ')'; }
  if (r.usedLastResort) return 'last resort';
  return 'closest eligible';
}

function _shortReason(record) {
  const r = record && record.result ? record.result : {};
  const code = r.reasonCode;
  const map = {
    ALL_FULL: 'all dealers busy', NONE_FOUND: 'none found', NO_CNG_DEALER: 'no CNG dealer in range',
    FUEL_UNKNOWN_NO_CNG: 'fuel type unknown, no CNG dealer', NOTES_DEALER_FILTERED: _one(r.reason),
  };
  return _clip(map[code] || _one(r.reason).replace(/^needs review:\s*/i, '') || 'needs review', 120);
}

function pickLine(record, tf) {
  const rec = record && typeof record === 'object' ? record : null;
  if (!rec) return '\uD83E\uDD16 Autopilot: needs review: dealer data unavailable';
  const snap = rec.dealerSnapshot;
  const r = rec.result || {};
  const review = !snap || r.status === 'needs_review' || r.fallbackNearest;
  if (review) {
    let s = '\uD83E\uDD16 Autopilot: needs review: ' + _shortReason(rec);
    if (snap) s += ' \u00B7 ' + (r.reasonCode === 'NOTES_DEALER_FILTERED' ? 'alternative' : 'nearest') + ' ' + _clip(_one(snap.name), 40) + ' (' + (_num(snap.miles) != null ? _mi(snap.miles) : '?') + ' mi, ' + (_num(snap.open) != null ? snap.open : 'n/a') + ' open)';
    return _clip(s, 200);
  }
  const open = _num(snap.open) != null ? snap.open : 'n/a';
  const miles = _num(snap.miles) != null ? _mi(snap.miles) : '?';
  const s = '\uD83E\uDD16 Autopilot pick: ' + _clip(_one(snap.name), 80) + ' \u00B7 ' + miles + ' mi \u00B7 ' + open + ' open \u00B7 ' + _starsOfRecord(rec) + ' \u00B7 ' + _comparison(rec);
  void tf;
  return _clip(s, 200);
}

// ── pieces ────────────────────────────────────────────────────────────────
function issueOf(tf, max) {
  const i = tf.issue || {};
  const parts = [];
  const sum = _one(i.summary);
  parts.push(sum || '[none]');
  if (_one(i.quote)) parts.push((_one(i.vendor) ? '1P ' + _clip(_one(i.vendor), 30) + ': ' : '') + '"' + _clip(_one(i.quote), 160) + '"');
  const codes = Array.isArray(i.codes) && i.codes.length ? i.codes : faultCodesOf(i.summary, i.quote);
  if (codes.length) parts.push('Fault codes: ' + codes.slice(0, 6).join(', '));
  return _clip(parts.join(' \u00B7 '), max || 300);
}
const TRIGGER_TEXT = { cancelled: 'cancelled', vendor_rejected: 'vendor rejected', cannot_complete: 'out of scope', out_of_scope: 'out of scope' };
function woOf(tf) {
  const w = tf.wo || {};
  const vendor = _one(w.vendor);
  const ro = _one(w.ro);
  const wr = _one(w.wrId);
  let base;
  if (!vendor && !ro && !wr) base = 'None';
  else if (ro) base = (vendor || 'WO') + ' \u00B7 WO ' + _clip(ro, 30);
  else base = (vendor || 'WR') + ' \u00B7 WR open, no WO #';
  const trig = TRIGGER_TEXT[w.trigger];
  if (trig && base !== 'None') base += ' \u00B7 *' + trig + '*' + (_one(w.triggerDate) ? ' (' + _clip(_one(w.triggerDate), 12) + ')' : '');
  return _clip(base, 120);
}
function _rg(tf) {
  const raw = _one(tf.rgUrl);
  if (!raw) return { none: true, url: null, long: false };
  const u = _https(raw, 2000);
  return { none: false, url: u, long: !u };
}
function downOf(tf) {
  const d = tf.down || {};
  const dur = _clip(_one(d.duration).replace(/\s*\d+m$/, ''), 12);
  const reason = _clip(_one(d.reason), 60);
  return [dur, reason].filter(Boolean).join(' \u00B7 ') || 'unknown';
}
function _readyOf(tf) { return tf.ready === 'No' ? 'No' : 'Yes'; }
function _addrOf(dl) {
  const a = _one(dl.address);
  const city = _one(dl.city);
  const st = _one(dl.state);
  if (!a) return [city, st].filter(Boolean).join(', ');
  if (city && !a.toLowerCase().includes(city.toLowerCase())) return _clip(a + ', ' + [city, st].filter(Boolean).join(', '), 120);
  return _clip(a, 120);
}
function _tags(dl) {
  const raw = Array.isArray(dl.tags) ? dl.tags : [];
  return _clip(raw.filter((t) => typeof t === 'string' && !/^integration-|^route-/.test(t))
    .map((t) => (t === 'cng' ? '\u26FD CNG' : t === 'mobile' ? '\uD83D\uDE90 Mobile' : _one(t))).filter(Boolean).join(' \u00B7 '), 80);
}
function _phones(dl) {
  const raw = _one(dl.phone);
  if (!raw) return '';
  const found = raw.match(/\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}/g) || [];
  const seen = []; 
  for (const m of found) {
    const d = m.replace(/\D/g, '');
    if (d.length === 10 && !seen.includes(d)) seen.push(d);
    if (seen.length === 2) break;
  }
  if (seen.length) return seen.map((d) => '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6)).join(' / ');
  return _clip(raw, 30);
}
function _integration(dl) {
  return dl.integrated === true
    ? '\uD83D\uDD17 Relay Garage/Reach' + SEP + '\u2705 assign directly in RG (no brokering needed)'
    : '\uD83D\uDD17 Not in Relay Garage' + SEP + 'via ' + (_one(dl.routeShort) || 'direct with dealer');
}
/** The dealer block lines (plain text, un-escaped, labels included) for the dealer, or null without one. */
function dealerLines(tf) {
  const dl = tf.dealer;
  if (!dl || !_one(dl.name)) return null;
  const open = _num(dl.open);
  const l1 = '\uD83C\uDFC1 *' + _clip(_one(dl.name), 80) + '*' + (_one(dl.pref) ? ' (Pref ' + _clip(_one(dl.pref), 5) + ')' : '')
    + SEP + '\uD83D\uDE9B ' + (open == null ? 'n/a' : open) + ' unit' + (open === 1 ? '' : 's') + ' assigned';
  const out = { head: l1, integration: _integration(dl) };
  const addr = _addrOf(dl);
  if (addr) out.address = '\uD83D\uDCCD ' + addr;
  const makes = dl.allMakes === true ? 'All makes' : _clip(_one(dl.franchise), 80);
  const tags = _tags(dl);
  const mk = [makes, tags].filter(Boolean).join(SEP);
  if (mk) out.makes = '\uD83D\uDD27 ' + mk;
  const contact = [];
  const ph = _phones(dl);
  if (ph) contact.push('\uD83D\uDCDE ' + ph);
  if (_one(dl.hours)) contact.push('\uD83D\uDD50 ' + _clip(_one(dl.hours), 60));
  if (_one(dl.poc)) contact.push('\uD83D\uDC64 ' + _clip(_one(dl.poc), 60));
  if (contact.length) out.contact = contact.join(SEP);
  return out;
}
const NO_ADDR = '[no address on file \u2013 add it in Sites]';
const NO_PLACE = '[location not available \u2013 check AAP]';
const NA_OFF = '[n/a \u2013 off-site]';
function _place(loc) {
  const parts = [];
  const city = _one(loc.city);
  if (city) parts.push(_clip(city, 60));
  const g = loc.gps;
  if (g && Number.isFinite(g.lat) && Number.isFinite(g.lng)) {
    const lat = g.lat.toFixed(5); const lng = g.lng.toFixed(5);
    parts.push({ link: MAPS + lat + ',' + lng, label: lat + ',' + lng });
  } else if (_one(loc.name)) parts.push(_clip(_one(loc.name), 80));
  return parts;
}
/** The three-line bottom section: location, gate and keys, partner. mode 'blocks' (mrkdwn with links) or 'text'. */
function bottomLines(tf, mode) {
  const loc = tf.loc || { kind: 'yard' };
  const blocks = mode === 'blocks';
  let l1;
  if (loc.kind === 'offsite') {
    const parts = _place(loc).map((p) => (typeof p === 'string' ? _esc(p) : (blocks ? '<' + p.link + '|' + p.label + '>' : p.label + ' (' + p.link + ')')));
    l1 = '\uD83D\uDCCD *Off-site* \u2013 ' + (parts.length ? parts.join(SEP) : NO_PLACE);
  } else {
    const geo = _clip(_one(loc.geofence) || _one(tf.site), 40);
    l1 = '\uD83D\uDCCD *Yard ' + _esc(geo) + '* \u2013 ' + (_one(loc.address) ? _esc(_clip(_one(loc.address), 120)) : NO_ADDR);
  }
  const off = loc.kind === 'offsite';
  const gate = off ? NA_OFF : (_one(tf.gate) ? _clip(_one(tf.gate), 40) : '[none]');
  const keys = off ? NA_OFF : (_one(tf.keys) ? _clip(_one(tf.keys), 80) : '[none]');
  const l2 = '\uD83D\uDD10 Gate ' + _esc(gate) + SEP + '\uD83D\uDD11 Keys ' + _esc(keys);
  const p = tf.partner || {};
  const scac = _clip(_one(p.scac) || 'unknown', 10);
  let who;
  if (!_one(p.name)) who = '[none on file]';
  else {
    const name = _clip(_one(p.name), 60);
    const ph = _one(p.phone);
    const tel = /^\+\d{7,16}$/.test(_s(p.tel)) ? p.tel : null;
    who = _esc(name) + (ph ? ' \u2013 ' + (blocks && tel ? '<tel:' + tel + '|' + _esc(_clip(ph, 30)) + '>' : _esc(_clip(ph, 30))) : '');
  }
  const l3 = '\uD83D\uDC64 *Partner:* ' + _esc(scac) + ' \u00B7 ' + who;
  return [l1, l2, l3];
}

function _btn(text, url) { return { type: 'button', text: { type: 'plain_text', text: _clip(text, 75), emoji: true }, url }; }
function _liveLine(mode) {
  return mode === 'blocks'
    ? '\u23F1\uFE0F Dealer data live from the <' + LOCATOR_PAGE_URL + '|OEM Dealer Locator> \u00B7 reply in thread with questions'
    : '\u23F1 Dealer data live from the OEM Dealer Locator (' + LOCATOR_PAGE_URL + ') \u00B7 reply in thread with questions';
}

function buildBlocks(tf, head) {
  const blocks = [];
  blocks.push({ type: 'header', text: { type: 'plain_text', text: _clip(head, 150), emoji: true } });
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: _clip('\uD83D\uDEE0\uFE0F *Issue / complaint*\n' + _esc(issueOf(tf, 300)), 3000) } });
  const rg = _rg(tf);
  const rgVal = rg.none ? '_none yet_' : (rg.url ? '<' + rg.url + '|Open>' : 'see AAP WR');
  blocks.push({
    type: 'section',
    fields: [
      { type: 'mrkdwn', text: _clip('\uD83D\uDCCB *Current WO*\n' + _esc(woOf(tf)), 2000) },
      { type: 'mrkdwn', text: '\uD83D\uDD17 *RG event*\n' + rgVal },
      { type: 'mrkdwn', text: _clip('\uD83D\uDD34 *Down*\n' + _esc(downOf(tf)), 2000) },
      { type: 'mrkdwn', text: _clip('\uD83D\uDE9A *Drivable?*\n' + _esc(_clip(_one(tf.drivableLabel) || 'Unknown \u2013 confirm', 30)), 2000) },
      { type: 'mrkdwn', text: '\u2705 *Ready for pickup?*\n' + _readyOf(tf) },
    ],
  });
  const su = _https(tf.serviceUrl, 300);
  if (su) blocks.push({ type: 'actions', elements: [Object.assign(_btn('\uD83D\uDCC4 Open WR in AAP', su), { style: 'primary' })] });
  blocks.push({ type: 'divider' });
  const dl = dealerLines(tf);
  if (dl) {
    const lines = [dl.head, dl.integration, dl.address, dl.makes, dl.contact].filter(Boolean);
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: _clip(lines.map(_esc).join('\n'), 3000) } });
  } else {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '\uD83C\uDFC1 *[none]* \u2013 needs review: ' + _esc(_clip(_one(tf.reviewReason) || 'choose the dealer', 120)) } });
  }
  const els = [];
  if (rg.url) els.push(_btn('\uD83D\uDD17 Open RG event', rg.url));
  if (dl && dl.address) {
    const q = _addrOf(tf.dealer);
    if (q) els.push(_btn('\uD83D\uDDFA\uFE0F Directions', MAPS + encodeURIComponent(q)));
  }
  if (els.length) blocks.push({ type: 'actions', elements: els });
  blocks.push({ type: 'divider' });
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: _clip(bottomLines(tf, 'blocks').join('\n'), 3000) } });
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: _clip(_esc(pickLine(tf.pick, tf)), 3000) }] });
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: _liveLine('blocks') }] });
  return blocks;
}

/** The text-only fallback (9.3): required lines are never dropped; optional parts are added in priority order within DM_TEXT_MAX. */
function buildFallback(tf, head) {
  const rg = _rg(tf);
  const rgText = rg.none ? 'none yet' : (rg.url && rg.url.length <= 200 ? rg.url : 'see AAP WR');
  const dl = dealerLines(tf);
  const req = {};
  req.head = '*' + _esc(head) + '*';
  req.issue = '\uD83D\uDEE0 *Issue / complaint:* ' + _esc(issueOf(tf, 300));
  req.wo = '\uD83D\uDCCB *Current WO:* ' + _esc(woOf(tf));
  req.rg = '\uD83D\uDD17 *RG event:* ' + rgText;
  req.down = '\uD83D\uDD34 *Down:* ' + _esc(downOf(tf)) + SEP + '\uD83D\uDE9A *Drivable?:* ' + _esc(_clip(_one(tf.drivableLabel) || 'Unknown \u2013 confirm', 30))
    + SEP + '\u2705 *Ready for pickup?:* ' + _readyOf(tf);
  req.dealer = dl ? _esc(dl.head) : '\uD83C\uDFC1 *[none]* \u2013 needs review: ' + _esc(_clip(_one(tf.reviewReason) || 'choose the dealer', 120));
  if (dl) req.integration = _esc(dl.integration);
  const bl = bottomLines(tf, 'text');
  req.loc = bl[0]; req.gate = bl[1]; req.partner = bl[2];
  const su = _https(tf.serviceUrl, 300);
  const opt = {
    pick: '\uD83E\uDD16 ' + _esc(pickLine(tf.pick, tf)).replace(/^\uD83E\uDD16\s*/, ''),
    units: null,
    address: dl && dl.address ? _esc(dl.address) : null,
    makes: dl && dl.makes ? _esc(dl.makes) : null,
    contact: dl && dl.contact ? _esc(dl.contact) : null,
    wr: su ? '\uD83D\uDCC4 Open WR in AAP: ' + su : null,
    live: _liveLine('text'),
  };
  // Order = block order. The required lines first fix the budget; each optional part is added only while the total stays within the limit.
  const order = ['head', 'issue', 'wo', 'rg', 'down', 'wr', 'dealer', 'integration', 'address', 'makes', 'contact', 'loc', 'gate', 'partner', 'pick', 'live'];
  const requiredKeys = new Set(['head', 'issue', 'wo', 'rg', 'down', 'dealer', 'integration', 'loc', 'gate', 'partner']);
  const lineOf = (k) => (k in req ? req[k] : opt[k]);
  const included = new Set(requiredKeys);
  const total = () => order.filter((k) => included.has(k) && lineOf(k)).map(lineOf).join('\n').length;
  for (const k of ['pick', 'address', 'makes', 'contact', 'wr', 'live']) {
    const line = lineOf(k);
    if (!line) continue;
    if (k === 'pick') {
      const room = DM_TEXT_MAX - total() - 1;
      if (room < 80) continue;
      opt.pick = _clip(opt.pick, room);
      included.add(k);
      continue;
    }
    included.add(k);
    if (total() > DM_TEXT_MAX) included.delete(k);
  }
  let body = order.filter((k) => included.has(k) && lineOf(k)).map(lineOf).join('\n');
  if (body.length > DM_TEXT_MAX) body = body.slice(0, DM_TEXT_MAX - 1) + ELLIPSIS;
  return body;
}

/** buildTicket(tf) -> { head, text, fallbackText, blocks }. Never throws on missing optional facts; every field has a default. */
function buildTicket(tf) {
  const f = tf && typeof tf === 'object' ? tf : {};
  const head = headOf(f);
  return { head, text: textOf(f, head), fallbackText: buildFallback(f, head), blocks: buildBlocks(f, head) };
}

module.exports = { buildTicket, pickLine, headOf, faultCodesOf, dealerLines, bottomLines, woOf, issueOf, LOCATOR_PAGE_URL, DM_TEXT_MAX, NA, MAPS };
