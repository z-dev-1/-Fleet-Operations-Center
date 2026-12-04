'use strict';
/**
 * orcha/fas/role-presets.js — role presets for the People tab (DESIGN 10.1). Pure apart from the
 * lazy sender-profiles lookup that pins data categories and request types to presetFor().
 *
 * Roles are the identityType values. A preset NEVER grants lifecycle or create-WR: an existing value
 * stays, a missing one is not_allowed, a vendor is forced to not_allowed and a Trusted value on a
 * new Carrier is lowered to may_request. Callers write the result through contact-book.upsert
 * (operator write, via 'role' or 'bulk'), whose invariants run again on the merged contact.
 */

const crypto = require('crypto');
const scope = require('./scope');

const ROLES = ['mcs', 'internal', 'carrier', 'vendor'];

const ROLE_INFO = {
  mcs: {
    label: 'MCS Buddy', defaultScope: 'all', coverMe: false, autoReply: 'on',
    can: 'Gets the dealer WO tickets for units in their scope and can ask about any unit in scope.',
    cannot: "Can't change a unit's lifecycle or create work requests until you allow it here. The app never sets Trusted on its own.",
  },
  internal: {
    label: 'Internal', defaultScope: 'all', coverMe: false, autoReply: 'on',
    can: 'Sees fleet data in their scope and can ask questions.',
    cannot: "Can't change lifecycle or create work requests until you allow it.",
  },
  carrier: {
    label: 'Carrier', defaultScope: 'pick', coverMe: false, autoReply: 'on',
    can: 'Asks about their own units: carrier <SCACs> at <sites>. Can be the ticket\'s partner contact.',
    cannot: "Can't see other carriers' units. Can't change lifecycle or create work requests unless you allow it (you approve each one).",
  },
  vendor: {
    label: 'Vendor', defaultScope: 'pick', coverMe: false, autoReply: 'on',
    can: 'Gets updates and answers about the units they work on.',
    cannot: 'Can never change lifecycle, create work requests or cover for you.',
  },
};

const PERMISSION_TEXT = {
  not_allowed: "Can't request this.",
  may_request: 'Can ask for it; you approve each one.',
  trusted_autonomous: 'Can do it without asking you (you set this).',
};
const _RANK = { not_allowed: 0, may_request: 1, trusted_autonomous: 2 };
const _PERMS = Object.keys(_RANK);
const HEADLINE = ['identityType', 'operators', 'domiciles', 'scopeVersion', 'lifecyclePermission', 'createWrPermission', 'coverMe'];
const SCOPE_REQUIRED = 'Choose at least one carrier and one domicile, or All';

function describePermission(value) {
  return PERMISSION_TEXT[value] || PERMISSION_TEXT.not_allowed;
}

const _perm = (v) => (_PERMS.includes(v) ? v : 'not_allowed');

function _currentScope(contact) {
  return { operators: scope.normalizeList(contact.operators), domiciles: scope.normalizeList(contact.domiciles) };
}

/**
 * applyRolePreset(contact, role, opts?) -> { patch, blocked:[reason] }
 * opts.scope = { operators, domiciles } chosen by the operator. Without it a complete existing scope is kept;
 * MCS Buddy and Internal otherwise default to All/All; Carrier and Vendor need a scope picked.
 */
function applyRolePreset(contact, role, opts) {
  const c = contact || {};
  if (!ROLES.includes(role)) return { patch: {}, blocked: ['INVALID_ROLE'] };
  const info = ROLE_INFO[role];
  const o = opts || {};
  const blocked = [];

  let sc;
  if (o.scope) sc = { operators: scope.normalizeList(o.scope.operators), domiciles: scope.normalizeList(o.scope.domiciles) };
  else {
    const cur = _currentScope(c);
    if (scope.isComplete(cur)) sc = cur;
    else if (info.defaultScope === 'all') sc = { operators: [scope.ALL], domiciles: [scope.ALL] };
    else sc = cur;
  }
  if (!scope.isComplete(sc)) blocked.push(SCOPE_REQUIRED);

  let lifecycle = _perm(c.lifecyclePermission);
  let createWr = _perm(c.createWrPermission);
  if (role === 'vendor') { lifecycle = 'not_allowed'; createWr = 'not_allowed'; }
  else if (role === 'carrier') {
    if (lifecycle === 'trusted_autonomous') lifecycle = 'may_request';
    if (createWr === 'trusted_autonomous') createWr = 'may_request';
  }

  const presetFor = require('./sender-profiles').presetFor;
  const cats = presetFor(role);
  const patch = {
    identityType: role,
    operators: sc.operators,
    domiciles: sc.domiciles,
    scopeVersion: 2,
    lifecyclePermission: lifecycle,
    createWrPermission: createWr,
    allowedDataCategories: cats.allowedDataCategories,
    permittedRequestTypes: cats.permittedRequestTypes,
  };
  if (role === 'vendor') patch.coverMe = false;
  return { patch, blocked };
}

function _widens(field, from, to) {
  if (field === 'lifecyclePermission' || field === 'createWrPermission') return (_RANK[to] || 0) > (_RANK[from] || 0);
  if (field === 'coverMe') return !from && !!to;
  if (field === 'identityType') return (to === 'internal' || to === 'mcs') && from !== 'internal' && from !== 'mcs';
  if (field === 'operators' || field === 'domiciles') {
    const a = scope.normalizeList(from);
    const b = scope.normalizeList(to);
    if (b.includes(scope.ALL)) return !a.includes(scope.ALL);
    return !a.includes(scope.ALL) && b.some((x) => !a.includes(x));
  }
  return false;
}

const _same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

function _currentValue(contact, field) {
  if (field === 'identityType') return contact.identityType || 'unknown';
  if (field === 'operators' || field === 'domiciles') return scope.normalizeList(contact[field]);
  if (field === 'scopeVersion') return contact.scopeVersion === 2 ? 2 : 1;
  if (field === 'lifecyclePermission' || field === 'createWrPermission') return _perm(contact[field]);
  if (field === 'coverMe') return !!contact.coverMe;
  return contact[field];
}

/** diffPatch(contact, patch) -> [{field, from, to, widening}] over the headline fields only. */
function diffPatch(contact, patch) {
  const c = contact || {};
  const changes = [];
  for (const field of HEADLINE) {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
    const from = _currentValue(c, field);
    const to = patch[field];
    if (_same(from, to)) continue;
    changes.push({ field, from, to, widening: _widens(field, from, to) });
  }
  return changes;
}

/** Short stable hash of a preview payload; the apply call must present the hash it was shown. */
function hashOf(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

/** previewRoleChange(contact, role, opts?) -> { changes, blocked, hash, patch } */
function previewRoleChange(contact, role, opts) {
  const c = contact || {};
  const r = applyRolePreset(c, role, opts);
  const changes = r.blocked.includes('INVALID_ROLE') ? [] : diffPatch(c, r.patch);
  const hash = hashOf({ id: c.id || '', role, updatedAt: c.updatedAt || '', changes, blocked: r.blocked });
  return { changes, blocked: r.blocked, hash, patch: r.patch };
}

module.exports = {
  ROLES, ROLE_INFO, HEADLINE, SCOPE_REQUIRED,
  applyRolePreset, previewRoleChange, describePermission, diffPatch, hashOf,
};
