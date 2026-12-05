/**
 * contact-book-people-logic.js: pure view model + HTML for the People tab (DESIGN 11.3, 10).
 * No DOM, no IPC. All untrusted strings (names, titles, companies, Slack text) go through the one esc().
 * Photos arrive from main as data: URLs only; anything else falls back to initials.
 */
import { esc } from './contact-book-dealers-logic.js';

export { esc };

export const ROLE_CHIPS = [
  { key: 'new', label: 'New \u00b7 needs review' },
  { key: 'mcs', label: 'MCS Buddy' },
  { key: 'internal', label: 'Internal' },
  { key: 'carrier', label: 'Carriers' },
  { key: 'vendor', label: 'Vendor (people)' },
  { key: 'more', label: 'More' },
];
export const ROLE_LABEL = { mcs: 'MCS Buddy', internal: 'Internal', carrier: 'Carrier', vendor: 'Vendor', unknown: 'New' };
export const PERM_LABEL = { not_allowed: 'Not allowed', may_request: 'May request', trusted_autonomous: 'Trusted' };
const PERM_HELP = {
  not_allowed: 'Blocked even if an operator clicks Approve.',
  may_request: 'Can request it; you approve it.',
  trusted_autonomous: 'The assistant may act without approval when every check passes.',
};
const DATA_URL_RE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

// People membership: Slack contacts plus roster-imported people (type 'person', no Slack id).
export const isPerson = (c) => !!c && (c.type === 'slack' || c.type === 'person');
export const isHidden = (c) => !!(c && (c.hidden || c.archived));
export function roleOf(c) { return c && ROLE_LABEL[c.identityType] && c.identityType !== 'unknown' ? c.identityType : 'unknown'; }

export function groupCounts(contacts) {
  const n = { new: 0, mcs: 0, internal: 0, carrier: 0, vendor: 0, more: 0 };
  for (const c of contacts || []) {
    if (!isPerson(c)) continue;
    if (isHidden(c)) { n.more++; continue; }
    const r = roleOf(c);
    n[r === 'unknown' ? 'new' : r]++;
  }
  return n;
}

export function filterPeople(contacts, o) {
  const opt = o || {};
  const q = String(opt.query || '').trim().toLowerCase();
  return (contacts || []).filter((c) => {
    if (!isPerson(c)) return false;
    if (opt.chip === 'more') { if (!isHidden(c)) return false; }
    else {
      if (isHidden(c)) return false;
      const r = roleOf(c);
      if ((opt.chip || 'new') !== (r === 'unknown' ? 'new' : r)) return false;
    }
    if (!q) return true;
    return [c.name, c.email, c.company, c.title, c.slackId].some((v) => String(v || '').toLowerCase().includes(q));
  });
}

export function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

export function avatarHtml(c, avatars) {
  const a = avatars && c && avatars[c.slackId];
  if (a && typeof a.dataUrl === 'string' && DATA_URL_RE.test(a.dataUrl)) {
    return '<span class="cbp-avatar"><img src="' + esc(a.dataUrl) + '" alt="" /></span>';
  }
  return '<span class="cbp-avatar">' + esc(initials(c && c.name)) + '</span>';
}

export function scopeChips(c) {
  const ops = Array.isArray(c.operators) ? c.operators : [];
  const doms = Array.isArray(c.domiciles) ? c.domiciles : [];
  const chip = (v) => '<span class="cbp-scope">' + esc(v === '*' ? 'All' : v) + '</span>';
  if (!ops.length && !doms.length) return '<span class="cbp-scope cbp-scope--none">No scope</span>';
  return ops.map(chip).join('') + (ops.length && doms.length ? '<span class="cbp-scope-x">\u00d7</span>' : '') + doms.map(chip).join('');
}

export function scopeSentence(c) {
  const ops = Array.isArray(c.operators) ? c.operators : [];
  const doms = Array.isArray(c.domiciles) ? c.domiciles : [];
  if (!ops.length && !doms.length) return 'No scope set: gets no fleet data.';
  if (ops.includes('*') && doms.includes('*')) return 'Can ask about every unit.';
  const o = ops.includes('*') ? 'any operator' : ops.join(', ');
  const d = doms.includes('*') ? 'any domicile' : doms.join(' and ');
  return 'Can ask about ' + (ops.length ? o + ' units' : 'units') + (doms.length ? ' at ' + d : '') + '.';
}

export function lockFields(c) {
  return c && c.locks && typeof c.locks === 'object' ? Object.keys(c.locks).filter((k) => c.locks[k]) : [];
}

function _lockHtml(c, field) {
  const l = c.locks && c.locks[field];
  if (!l) return '';
  const when = l.at ? String(l.at).slice(0, 10) : 'earlier';
  return ' <button class="cbp-lock" data-action="unlock" data-field="' + esc(field) + '" title="you set this on ' + esc(when) + '. Click to let the app update this again">\ud83d\udd12</button>';
}

export function rowHtml(c, o) {
  const opt = o || {};
  const life = PERM_LABEL[c.lifecyclePermission] || 'Not allowed';
  const wr = PERM_LABEL[c.createWrPermission] || 'Not allowed';
  const off = c.autoReply === 'off';
  const needs = opt.needsReply && opt.needsReply[c.id] ? opt.needsReply[c.id] : 0;
  const selected = !!(opt.selected && opt.selected.has && opt.selected.has(c.id));
  return '<div class="cbp-row" data-id="' + esc(c.id) + '">' +
    '<input type="checkbox" class="cbp-check" data-action="select"' + (selected ? ' checked' : '') + ' /> ' + avatarHtml(c, opt.avatars) +
    ' <b>' + esc(c.name) + '</b><span class="cbp-meta"> \u00b7 ' + esc(c.company || '') + (c.title ? ' \u00b7 ' + esc(c.title) : '') + '</span>' +
    ' <span class="cbp-role">' + esc(ROLE_LABEL[roleOf(c)]) + '</span> ' + scopeChips(c) +
    '<span class="cbp-meta"> Lifecycle: ' + esc(life) + ' \u00b7 WR: ' + esc(wr) + '</span>' +
    (c.identityType === 'carrier' && c.primaryForTickets ? ' <span class="cbp-primary">\u2b50 Primary</span>' : '') +
    '<div class="cbp-meta">' + esc(c.email || '') + (c.timezone ? ' \u00b7 ' + esc(c.timezone) : '') + '</div>' +
    '<div class="cbp-line">Auto-reply <button class="cbp-switch' + (off ? '' : ' on') + '" data-action="autoreply" data-value="' + (off ? 'on' : 'off') + '" role="switch" aria-checked="' + (!off) + '"' + (c.slackId ? '' : ' disabled title="No Slack id: nothing to auto-reply to"') + '>' + (off ? 'Off' : 'On') + '</button>' +
    (needs ? ' <span class="cbp-needs">Needs reply (' + esc(needs) + ')</span> <button class="cbp-btn" data-action="mark-handled">Mark handled</button>' : '') +
    ' <button class="cbp-btn" data-action="slack-msg">Message</button>' + (c.email ? ' <button class="cbp-btn" data-action="email-contact">Email</button>' : '') +
    ' <button class="cbp-btn" data-action="open">Edit</button></div></div>';
}

export function newRowHtml(c, sug, o) {
  const opt = o || {};
  const selected = !!(opt.selected && opt.selected.has && opt.selected.has(c.id));
  let sline = 'No suggestion yet';
  let buttons = '';
  if (sug && sug.role) {
    const why = (sug.reasons && sug.reasons[0]) ? ' (' + sug.reasons[0] + ')' : '';
    if (sug.role === 'hide') { sline = 'Suggested: Hide' + why; buttons = '<button class="cbp-btn" data-action="hide">Hide</button>'; }
    else if (sug.role === 'archive') { sline = 'Suggested: Archive' + why; buttons = '<button class="cbp-btn" data-action="archive">Archive</button>'; }
    else {
      sline = 'Suggested: ' + (ROLE_LABEL[sug.role] || sug.role) + why + (sug.alt ? ' \u00b7 or ' + (ROLE_LABEL[sug.alt.role] || sug.alt.role) + ' (' + sug.alt.reason + ')' : '');
      buttons = '<button class="cbp-btn cbp-confirm" data-action="confirm-role" data-role="' + esc(sug.role) + '">Confirm ' + esc(ROLE_LABEL[sug.role] || sug.role) + '</button>' +
        (sug.alt ? '<button class="cbp-btn" data-action="confirm-role" data-role="' + esc(sug.alt.role) + '">Make ' + esc(ROLE_LABEL[sug.alt.role] || sug.alt.role) + '\u2026</button>' : '');
    }
  }
  return '<div class="cbp-row cbp-new" data-id="' + esc(c.id) + '">' +
    '<input type="checkbox" class="cbp-check" data-action="select"' + (selected ? ' checked' : '') + ' /> ' + avatarHtml(c, opt.avatars) +
    ' <b>' + esc(c.name) + '</b><span class="cbp-meta"> \u00b7 ' + esc(c.company || '') + (c.title ? ' \u00b7 ' + esc(c.title) : '') + '</span>' +
    '<div class="cbp-meta cbp-suggest">' + esc(sline) + '</div>' +
    '<div class="cbp-line">' + buttons + '<button class="cbp-btn" data-action="not-now" data-role="' + esc((sug && sug.role) || 'none') + '">Not now</button>' +
    '<button class="cbp-btn" data-action="open">Details</button></div></div>';
}

function _radio(field, cur, vals, disabled) {
  return vals.map((v) => '<label class="cbp-radio"><input type="radio" name="cbp-' + field + '" data-action="draft" data-field="' + field + '" data-value="' + v + '"' + (cur === v ? ' checked' : '') + (disabled ? ' disabled' : '') + ' /> ' + esc(PERM_LABEL[v]) + '</label>').join('');
}

export function scopeEditorHtml(kind, label, list, disabled) {
  const all = list.includes('*');
  return '<div class="cbp-scope-edit" data-kind="' + kind + '"><span class="cbp-meta">' + esc(label) + '</span> ' +
    (all ? '<span class="cbp-scope">All</span>' : list.map((v) => '<span class="cbp-scope">' + esc(v) + ' <button class="cbp-x" data-action="scope-remove" data-kind="' + kind + '" data-value="' + esc(v) + '">\u2715</button></span>').join('')) +
    (all ? '' : ' <input class="cbp-input cbp-scope-input" data-action="scope-add" data-kind="' + kind + '" placeholder="+" />') +
    ' <label class="cbp-radio"><input type="checkbox" data-action="scope-all" data-kind="' + kind + '"' + (all ? ' checked' : '') + (disabled ? ' disabled' : '') + ' /> All</label></div>';
}

/** The contact detail drawer. `d` is the draft (current form values), `o` has history, trusted ack, preview. */
export function detailHtml(c, d, o) {
  const opt = o || {};
  if (!c) return '';
  const draft = Object.assign({}, c, d || {});
  const vendor = roleOf(c) === 'vendor';
  const carrier = roleOf(c) === 'carrier';
  const ops = Array.isArray(draft.operators) ? draft.operators : [];
  const doms = Array.isArray(draft.domiciles) ? draft.domiciles : [];
  const perms = opt.trustedAck ? ['not_allowed', 'may_request', 'trusted_autonomous'] : ['not_allowed', 'may_request'];
  const sugg = c.suggestedChanges && typeof c.suggestedChanges === 'object' ? Object.keys(c.suggestedChanges) : [];
  const roles = ['internal', 'mcs', 'carrier', 'vendor'].map((r) => '<button class="cbp-chip' + (roleOf(c) === r ? ' on' : '') + '" data-action="role" data-role="' + r + '">' + esc(ROLE_LABEL[r]) + '</button>').join('');
  const help = (v) => '<div class="cbp-meta">' + esc(PERM_HELP[v] || '') + '</div>';
  const comm = draft.communicationPreferences && typeof draft.communicationPreferences === 'object' ? draft.communicationPreferences : {};
  const phoneRow = carrier
    ? '<div class="cbp-box"><b>Partner contact</b>' +
      '<div class="cbp-meta">Name' + _lockHtml(c, 'name') + '</div>' +
      '<div><input class="cbp-input" data-action="draft-text" data-field="name" placeholder="Full name (e.g. Juan Velez)" value="' + esc(draft.name || '') + '" /></div>' +
      '<div class="cbp-meta">Phone' + _lockHtml(c, 'phone') + '</div>' +
      '<div><input class="cbp-input" data-action="draft-text" data-field="phone" placeholder="Phone" value="' + esc(draft.phone || '') + '" /></div>' +
      (c.slackPhone && c.slackPhone !== draft.phone ? '<div class="cbp-meta">Slack has ' + esc(c.slackPhone) + ' <button class="cbp-btn" data-action="use-slack-phone">Use</button></div>' : '') +
      '<label class="cbp-radio"><input type="checkbox" data-action="draft-bool" data-field="primaryForTickets"' + (draft.primaryForTickets ? ' checked' : '') + ' /> \u2b50 Primary contact for tickets</label>' +
      '<div class="cbp-meta">Goes on dealer tickets for ' + esc(ops.join(', ') || 'this carrier') + (doms.length ? ' at ' + esc(doms.join(', ')) : '') + '.</div></div>'
    : '';
  const hist = (opt.history || []).slice(0, 10).map((e) => '<li>' + esc(String(e.at || '').slice(0, 16).replace('T', ' ')) + ' \u00b7 ' + esc(e.actor || '') + ' \u00b7 ' + esc(e.field || '') + (e.to !== undefined && e.to !== '' ? ' \u2192 ' + esc(e.to) : '') + (e.note ? ' (' + esc(e.note) + ')' : '') + '</li>').join('');
  return '<div class="cbp-detail" data-id="' + esc(c.id) + '">' +
    '<div class="cbp-dhead"><b>' + esc(c.name) + '</b> <button class="cbp-x" data-action="close">\u2715</button></div>' +
    '<div>' + avatarHtml(c, opt.avatars) + ' <span class="cbp-meta">' + esc(c.company || '') + (c.title ? ' \u00b7 ' + esc(c.title) : '') + '</span></div>' +
    '<div class="cbp-meta">' + esc(c.email || '') + (c.timezone ? ' \u00b7 tz ' + esc(c.timezone) : '') + (c.slackId ? ' \u00b7 Slack ' + esc(c.slackId) : '') + '</div>' +
    (c.slackFlags && (c.slackFlags.guest || c.slackFlags.ultraGuest || c.slackFlags.stranger) ? '<div class="cbp-meta">Slack Connect / guest' + (c.slackTeamName ? ' \u00b7 ' + esc(c.slackTeamName) : '') + '</div>' : '') +
    (c.slackFlags && c.slackFlags.bot ? '<button class="cbp-btn" data-action="hide">Hide</button>' : '') +
    (c.slackFlags && c.slackFlags.deleted ? '<button class="cbp-btn" data-action="archive">Archive</button>' : '') +
    '<div class="cbp-box"><b>Role</b>' + _lockHtml(c, 'identityType') + '<div>' + roles + '</div>' + (opt.rolePreview ? rolePreviewHtml(opt.rolePreview) : '') + '</div>' +
    '<div class="cbp-box"><b>Who gets what</b>' + _lockHtml(c, 'operators') + scopeEditorHtml('operators', 'Operators', ops, false) + scopeEditorHtml('domiciles', 'Domiciles', doms, false) +
      '<div class="cbp-meta">' + esc(scopeSentence(draft)) + '</div></div>' +
    '<div class="cbp-box"><b>Permissions</b>' +
      (vendor ? '<div class="cbp-meta">Vendors can ask and get updates. Lifecycle changes, creating work requests and covering are never allowed for a vendor.</div>' : '') +
      '<div class="cbp-meta">Lifecycle change' + _lockHtml(c, 'lifecyclePermission') + '</div><div>' + _radio('lifecyclePermission', vendor ? 'not_allowed' : draft.lifecyclePermission || 'not_allowed', perms, vendor) + '</div>' + help(draft.lifecyclePermission || 'not_allowed') +
      '<div class="cbp-meta">Create work request' + _lockHtml(c, 'createWrPermission') + '</div><div>' + _radio('createWrPermission', vendor ? 'not_allowed' : draft.createWrPermission || 'not_allowed', perms, vendor) + '</div>' + help(draft.createWrPermission || 'not_allowed') +
      '<label class="cbp-radio"><input type="checkbox" data-action="draft-bool" data-field="coverMe"' + (draft.coverMe ? ' checked' : '') + (vendor ? ' disabled' : '') + ' /> Covering: full assistant</label>' + _lockHtml(c, 'coverMe') +
      '<div class="cbp-meta">Only for Internal, MCS or All/All scope.</div>' +
      '<div class="cbp-meta">Communication: <label><input type="checkbox" data-action="draft-comm" data-field="slack"' + (comm.slack !== false ? ' checked' : '') + ' /> Slack</label> <label><input type="checkbox" data-action="draft-comm" data-field="email"' + (comm.email ? ' checked' : '') + ' /> Email</label></div>' +
      '<div class="cbp-meta"><button class="cbp-btn" data-action="advanced">Advanced ' + (opt.advanced ? '\u25be' : '\u25b8') + '</button></div>' +
      (opt.advanced ? '<div class="cbp-meta">Trusted lets the assistant act without approval. <label><input type="checkbox" data-action="ack-trusted"' + (opt.trustedAck ? ' checked' : '') + ' /> I understand</label></div>' : '') +
    '</div>' +
    phoneRow +
    '<div class="cbp-box"><b>Auto-reply</b> <button class="cbp-switch' + (draft.autoReply === 'off' ? '' : ' on') + '" data-action="draft-autoreply" data-value="' + (draft.autoReply === 'off' ? 'on' : 'off') + '"' + (c.slackId ? '' : ' disabled') + '>' + (draft.autoReply === 'off' ? 'Off' : 'On') + '</button>' + _lockHtml(c, 'autoReply') +
      '<div class="cbp-meta">Off: the app reads messages but never replies; you reply by hand.</div></div>' +
    (sugg.length ? '<div class="cbp-box"><b>Suggested changes</b>' + sugg.map((f) => '<div class="cbp-sugg" data-field="' + esc(f) + '">Slack says ' + esc(f) + ': ' + esc(c.suggestedChanges[f] && c.suggestedChanges[f].value) + ' <button class="cbp-btn" data-action="accept-suggestion" data-field="' + esc(f) + '">Accept</button> <button class="cbp-btn" data-action="dismiss-suggestion" data-field="' + esc(f) + '">Dismiss</button></div>').join('') + '</div>' : '') +
    '<label class="cbp-radio"><input type="checkbox" data-action="draft-bool" data-field="enabled"' + (draft.enabled !== false ? ' checked' : '') + ' /> Enabled</label>' +
    '<div class="cbp-box"><b>History</b><ul>' + (hist || '<li class="cbp-meta">No changes recorded.</li>') + '</ul></div>' +
    '<div class="cbp-line"><button class="cbp-btn" data-action="close">Cancel</button> <button class="cbp-btn cbp-confirm" data-action="save">Save</button></div></div>';
}

export function rolePreviewHtml(p) {
  if (!p) return '';
  if (p.ok === false) return '<div class="cbp-meta cbp-err">Could not preview (' + esc(p.code || 'error') + ')</div>';
  const changes = (p.changes || []).map((c) => '<li>' + esc(c.field) + ': ' + esc(c.from) + ' \u2192 ' + esc(c.to) + (c.widening ? ' (widens access)' : '') + '</li>').join('');
  const blocked = (p.blocked || []).map((b) => '<li class="cbp-err">' + esc(typeof b === 'string' ? b : (b && (b.message || b.code)) || 'blocked') + '</li>').join('');
  const conflicts = (p.conflicts || []).map((k) => '<li>' + esc(k.name || k.id) + '</li>').join('');
  return '<div class="cbp-preview"><ul>' + changes + blocked + '</ul>' +
    (conflicts ? '<div class="cbp-meta">These MCS Buddies overlap this scope:</div><ul>' + conflicts + '</ul><button class="cbp-btn" data-action="role-apply" data-demote="1">Demote them and apply</button>' : '') +
    (p.blocked && p.blocked.length ? '' : '<button class="cbp-btn cbp-confirm" data-action="role-apply">Apply</button>') + '</div>';
}

export function bulkBarHtml(count) {
  return count ? '<div class="cbp-bulkbar">' + esc(count) + ' selected <button class="cbp-btn" data-action="bulk-open">Bulk edit\u2026</button> <button class="cbp-btn" data-action="bulk-clear">Clear</button></div>' : '';
}

export function bulkModalHtml(b) {
  if (!b) return '';
  const rows = ((b.preview && b.preview.items) || []).map((i) => '<li>' + esc(i.name) + ': ' + (i.changes || []).map((c) => esc(c.field) + ' ' + esc(c.from) + ' \u2192 ' + esc(c.to)).join(', ') + '</li>').join('');
  const skipped = ((b.preview && b.preview.skipped) || []).map((s) => '<li class="cbp-meta">Skipped ' + esc(s.id) + ': ' + esc(s.reason) + '</li>').join('');
  const opts = (name, vals) => vals.map((v) => '<button class="cbp-chip' + (b.change[name] === v[0] ? ' on' : '') + '" data-action="bulk-set" data-field="' + name + '" data-value="' + v[0] + '">' + esc(v[1]) + '</button>').join('');
  return '<div class="cbp-modal"><b>Bulk edit \u00b7 ' + esc(b.ids.length) + ' contacts</b>' +
    '<div><span class="cbp-meta">Role</span> ' + opts('role', [['internal', 'Internal'], ['mcs', 'MCS Buddy'], ['carrier', 'Carrier'], ['vendor', 'Vendor']]) + '</div>' +
    '<div><span class="cbp-meta">Auto-reply</span> ' + opts('autoReply', [['on', 'On'], ['off', 'Off']]) + '</div>' +
    '<div><span class="cbp-meta">Lifecycle</span> ' + opts('lifecyclePermission', [['not_allowed', 'Not allowed'], ['may_request', 'May request']]) + '</div>' +
    '<div><span class="cbp-meta">Create WR</span> ' + opts('createWrPermission', [['not_allowed', 'Not allowed'], ['may_request', 'May request']]) + '</div>' +
    (b.preview ? (b.preview.ok === false ? '<div class="cbp-err">' + esc(b.preview.code || 'error') + '</div>' : '<ul>' + rows + skipped + '</ul>') : '<div class="cbp-meta">Pick a change to preview it.</div>') +
    '<div class="cbp-line"><button class="cbp-btn" data-action="bulk-cancel">Cancel</button>' +
    (b.preview && b.preview.ok !== false && (b.preview.items || []).length ? ' <button class="cbp-btn cbp-confirm" data-action="bulk-apply">Apply to ' + esc(b.preview.items.length) + '</button>' : '') + '</div></div>';
}

export function overviewHtml(ov) {
  if (!ov || ov.ok === false) return '<div class="cbp-meta">Overview unavailable.</div>';
  const rows = Object.keys(ov.roles || {}).filter((r) => ov.roles[r].total).map((r) => {
    const x = ov.roles[r];
    const life = x.lifecycle || {}; const wr = x.createWr || {};
    return '<tr><td>' + esc(ROLE_LABEL[r] || r) + '</td><td>' + esc(x.total) + '</td><td>' + esc(life.may_request || 0) + ' may / ' + esc(life.trusted_autonomous || 0) + ' trusted</td><td>' +
      esc(wr.may_request || 0) + ' may / ' + esc(wr.trusted_autonomous || 0) + ' trusted</td><td>' + esc(x.coverOn) + '</td><td>' + esc(x.autoReplyOff) + '</td><td>' + esc(x.scopeAll) + ' all / ' + esc(x.scopeLimited) + ' limited</td></tr>';
  }).join('');
  return '<table class="cbp-table"><tr><th>Role</th><th>People</th><th>Lifecycle</th><th>Create WR</th><th>Covering</th><th>Auto-reply off</th><th>Scope</th></tr>' + rows + '</table>';
}

export function peopleHtml(s) {
  const counts = groupCounts(s.contacts);
  const chips = ROLE_CHIPS.map((c) => '<button class="cbp-chip' + (s.chip === c.key ? ' on' : '') + '" data-action="chip" data-key="' + c.key + '">' + esc(c.label) + ' (' + esc(counts[c.key]) + ')</button>').join('');
  const list = filterPeople(s.contacts, { chip: s.chip, query: s.query });
  const o = { avatars: s.avatars, needsReply: s.needsReply, selected: s.selected };
  const rows = list.length ? list.map((c) => (s.chip === 'new' ? newRowHtml(c, s.suggestions && s.suggestions[c.id], o) : rowHtml(c, o))).join('') : '<div class="cbp-empty">Nobody in this group.</div>';
  const detail = s.detailId ? detailHtml((s.contacts || []).find((c) => c.id === s.detailId), s.draft, { avatars: s.avatars, history: s.history, advanced: s.advanced, trustedAck: s.trustedAck, rolePreview: s.rolePreview }) : '';
  return '<div class="cbp"><div class="cbp-head">' + chips +
    ' <input class="cbp-input" data-action="search" placeholder="Search name, email, company, title, Slack id" value="' + esc(s.query || '') + '" />' +
    ' <button class="cbp-btn" data-action="overview-toggle">Who can do what</button> <button class="cbp-btn" data-action="backfill">Refresh from Slack</button></div>' +
    bulkBarHtml(s.selected ? s.selected.size : 0) + bulkModalHtml(s.bulk) +
    (s.overviewOn ? overviewHtml(s.overview) : '') +
    '<div class="cbp-layout"><div class="cbp-list">' + rows + '</div>' + (detail ? '<div class="cbp-detail-wrap">' + detail + '</div>' : '') + '</div>' +
    (s.notice ? '<div class="cbp-notice">' + esc(s.notice) + '</div>' : '') + '</div>';
}
