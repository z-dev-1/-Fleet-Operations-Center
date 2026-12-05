/**
 * contact-book-gear-logic.js: pure HTML + parsing for the Contact Book gear drawer and the header auto-reply control
 * (DESIGN 21). Moved from Settings: the DM auto-reply group, retire-legacy toggle, email domain mappings, change log.
 * Element ids keep their old names with a `cb-` prefix so both views can be in the DOM without duplicate ids.
 */
import { esc } from './contact-book-dealers-logic.js';

export { esc };

export const AR_MODES = [['shadow', 'Shadow'], ['approval', 'Approval'], ['autonomous', 'Autonomous']];
export const PICK_FIELDS = [
  ['capacity', 'Full at (open units)'], ['lessBy', 'Prefer a dealer with this many fewer open'], ['starsUp', 'Prefer this many more stars'],
  ['tieMi', 'Integrated tie-break within (mi)'], ['pickMaxAgeMin', 'Stored pick stays fresh (min)'],
];

/** "domain = value" per line -> { domain: value } (moved with the mappings box, same parsing). */
export function parseMapLines(text) {
  const out = {};
  String(text || '').split(/\n+/).forEach((line) => {
    const m = line.split('=');
    if (m.length >= 2) {
      const domain = m[0].trim().toLowerCase();
      const val = m.slice(1).join('=').trim();
      if (domain && val) out[domain] = val;
    }
  });
  return out;
}
export function toMapLines(obj) {
  return Object.entries(obj || {}).map(([k, v]) => k + ' = ' + v).join('\n');
}

export function relTime(ms, nowMs) {
  if (!ms) return 'never';
  const diff = (nowMs || Date.now()) - ms;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  return Math.floor(diff / 86400000) + 'd ago';
}

export function threadListHtml(config, replyLog, nowMs) {
  const threads = (config && config.threads) || {};
  const ids = Object.keys(threads);
  if (!ids.length) return '<div class="cbg-hint">No monitored DM threads yet. Threads are added automatically when the poller first sees a DM.</div>';
  const counts = {};
  (replyLog || []).forEach((r) => { if (r && r.channelId) counts[r.channelId] = (counts[r.channelId] || 0) + 1; });
  return ids.map((id) => {
    const t = threads[id] || {};
    const n = counts[id] || 0;
    return '<div class="cbg-thread"><span>' + esc(t.name || id) + '</span>' + (t.isGroup ? ' <span class="cbg-tag">Group</span>' : '') +
      (n ? ' <span class="cbg-tag">' + esc(n) + ' repl' + (n === 1 ? 'y' : 'ies') + '</span>' : '') +
      ' <span class="cbg-hint">last seen ' + esc(relTime(t.lastSeenTs ? t.lastSeenTs * 1000 : null, nowMs)) + '</span></div>';
  }).join('');
}

export function ticketBoxHtml(g) {
  const row = g.ticketRow;
  const seg = row ? row.segments.map((s) => '<button class="cbg-seg' + (row.mode === s.mode ? ' on' : '') + '" data-action="ticket-mode" data-mode="' + esc(s.mode) + '"' + (s.locked ? ' disabled' : '') + (s.title ? ' title="' + esc(s.title) + '"' : '') + '>' + esc(s.label) + '</button>').join('')
    : '<span class="cbg-hint">Autopilot status unavailable.</span>';
  const st = g.pickSettings || {};
  const fields = PICK_FIELDS.map(([k, label]) => '<label class="cbg-field">' + esc(label) + ' <input class="cbg-input" type="number" data-action="pick-setting" data-key="' + k + '" value="' + esc(st[k] == null ? '' : st[k]) + '" /></label>').join('');
  const orphans = (g.orphans || []).length
    ? '<div class="cbg-hint">Flags for dealers no longer in the locator (' + esc(g.orphans.length) + '): ' + g.orphans.map((o) => esc(o.name || o.key)).join(', ') + '</div>' : '';
  return '<div class="cbg-box" id="cb-gear-tickets"><div class="cbg-title">\ud83c\udfab Dealer WO tickets (autopilot)</div><div class="cbg-segs">' + seg + '</div>' +
    (g.ticketErr ? '<div class="cbg-err">' + esc(g.ticketErr) + '</div>' : '') +
    '<div class="cbg-title">Pick settings</div>' + fields + (g.pickErr ? '<div class="cbg-err">' + esc(g.pickErr) + '</div>' : '') + orphans + '</div>';
}

export function dmGroupHtml(g) {
  const cfg = g.dmConfig || {};
  const off = g.offPeople || [];
  return '<div class="cbg-box" id="cb-sect-dm-autoreply"><div class="cbg-title">\ud83d\udcac DM Auto-Reply</div>' +
    '<div class="cbg-hint">Replies to your personal Slack DMs as you. Holds anything it is not confident about for your review in Orcha.</div>' +
    '<label class="cbg-field"><input type="checkbox" id="cb-dm-ar-enabled" data-action="dm-enabled"' + (cfg.enabled ? ' checked' : '') + ' /> Enable</label>' +
    '<label class="cbg-field">Mode <select class="cbg-input" id="cb-fas-mode" data-action="ar-mode">' + AR_MODES.map(([v, l]) => '<option value="' + v + '"' + (g.mode === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select></label>' +
    '<label class="cbg-field"><input type="checkbox" id="cb-fas-retire-legacy" data-action="retire-legacy"' + (g.retire !== false ? ' checked' : '') + ' /> Retire legacy reasoning (recommended)</label>' +
    '<div class="cbg-hint">When on, the old DM and partner reply engines never answer on their own; a FAS failure goes to manual review. Turn off only as a temporary rollback.</div>' +
    '<div id="cb-dm-ar-thread-list">' + threadListHtml(cfg, g.replyLog, g.now) + '</div>' +
    '<div class="cbg-title">People with auto-reply off (' + esc(off.length) + ')</div>' +
    (off.length ? off.map((p) => '<div class="cbg-thread" data-id="' + esc(p.id) + '"><span>' + esc(p.name) + '</span> <button class="cbg-btn" data-action="reenable">Re-enable</button></div>').join('') : '<div class="cbg-hint">Nobody.</div>') +
    '<div class="cbg-hint" id="cb-dm-ar-status">' + esc(g.dmStatus || '') + '</div></div>';
}

export function mappingsHtml(g) {
  const m = g.mappings || {};
  return '<div class="cbg-box"><div class="cbg-title">\ud83c\udff7 Email domain mappings</div>' +
    '<div class="cbg-hint">domain = SCAC for carriers, domain = vendor name for vendors; @amazon.com is always internal. These classify NEW email senders that are not contacts yet.</div>' +
    '<label class="cbg-field">Carrier domains (domain = SCAC)<textarea class="cbg-input" id="cb-fas-map-carrier" rows="3" data-action="map-text" data-kind="carrier">' + esc(toMapLines(m.carrierDomains)) + '</textarea></label>' +
    '<label class="cbg-field">Vendor domains (domain = vendor name)<textarea class="cbg-input" id="cb-fas-map-vendor" rows="3" data-action="map-text" data-kind="vendor">' + esc(toMapLines(m.vendorDomains)) + '</textarea></label>' +
    '<button class="cbg-btn" id="cb-fas-map-save" data-action="map-save">Save mappings</button></div>';
}

export function changeLogHtml(entries) {
  const rows = (entries || []).length ? entries.map((e) => '<div class="cbg-hint">' + esc(String(e.at || '').slice(0, 16).replace('T', ' ')) + ' \u00b7 ' + esc(e.actor || '') + ' \u00b7 ' + esc(e.slackId || e.contactId || '') + ' \u00b7 ' + esc(e.field || '') +
    (e.to !== undefined && e.to !== '' ? ' \u2192 ' + esc(e.to) : '') + (e.note ? ' (' + esc(e.note) + ')' : '') + '</div>').join('') : '<div class="cbg-hint">No changes recorded yet.</div>';
  return '<div class="cbg-box"><div class="cbg-title">\ud83d\udcdc Change log</div><div id="cb-fas-identity-log">' + rows + '</div></div>';
}

export function moveStatusHtml(ms) {
  const steps = ms && ms.ok !== false && ms.steps ? ms.steps : null;
  if (!steps) return '<div class="cbg-box"><div class="cbg-title">\ud83d\udd27 One-time move</div><div class="cbg-hint">Status unavailable.</div></div>';
  const lp = steps.legacyProfiles || {};
  const lines = [];
  if (lp.done) lines.push('\u2713 Legacy sender profiles moved into contacts (backup kept)' + (lp.result ? ': merged ' + lp.result.merged + ', created ' + lp.result.created : ''));
  else lines.push('Legacy sender profiles: not moved yet (runs at startup).');
  lines.push(steps.manualLocks && steps.manualLocks.done ? '\u2713 Manual settings locked' : 'Manual settings: pending');
  lines.push(steps.vendorWipe && steps.vendorWipe.done ? '\u2713 Old vendor cards cleared (dealers now come from the live locator)' : 'Old vendor cards: pending');
  return '<div class="cbg-box"><div class="cbg-title">\ud83d\udd27 One-time move</div>' + lines.map((l) => '<div class="cbg-hint">' + esc(l) + '</div>').join('') + '</div>';
}

export function recheckHtml() {
  return '<div class="cbg-box"><div class="cbg-title">Slack re-check</div><div class="cbg-hint">Contacts added automatically are re-checked against Slack every 7 days (leader host). Suggestions appear on the contact; nothing changes without your click.</div></div>';
}

export function gearHtml(g) {
  return '<div class="cbg"><div class="cbg-head"><b>\u2699 Contact Book settings</b> <button class="cbg-btn" data-action="gear-close">\u2715</button></div>' +
    ticketBoxHtml(g) + dmGroupHtml(g) + mappingsHtml(g) + changeLogHtml(g.log) + moveStatusHtml(g.move) + recheckHtml() +
    (g.notice ? '<div class="cbg-hint cbg-notice">' + esc(g.notice) + '</div>' : '') + '</div>';
}

export function headerHtml(h) {
  const off = h.off || 0;
  return '<span class="cbh-label">\ud83d\udcac Auto-reply</span> <button class="cbg-switch' + (h.enabled ? ' on' : '') + '" data-action="hdr-toggle" role="switch" aria-checked="' + (!!h.enabled) + '">' + (h.enabled ? 'On' : 'Off') + '</button>' +
    ' <select class="cbg-input" data-action="hdr-mode">' + AR_MODES.map(([v, l]) => '<option value="' + v + '"' + (h.mode === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>' +
    ' <span class="cbg-hint">' + esc(off) + ' ' + (off === 1 ? 'person' : 'people') + ' off</span>';
}
