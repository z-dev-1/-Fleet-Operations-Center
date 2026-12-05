/**
 * contact-book.js: Contact Book panel shell (Dealers, Sites, People).
 *
 * The shell only hosts the tab views and the panel open/close. Each tab is its own module with a pure
 * *-logic.js string builder and one delegated listener per view root:
 *   contact-book-dealers.js  live OEM dealer locator, autopilot pick, flags, map
 *   contact-book-sites.js    fleet domiciles merged with domicile contacts
 *   contact-book-people.js   Slack people: roles, scope, permissions, auto-reply, history
 * Dealers are read live from the locator; there are no vendor cards to add or edit here.
 */
import bus from '../bus.js';
import defaultToast from './toast.js';
import dealerClient from '../util/dealer-client.js';
import { createDealersView, loadLeafletLazy } from './contact-book-dealers.js';
import { createSitesView } from './contact-book-sites.js';
import { createPeopleView } from './contact-book-people.js';
import { createGearView, createHeaderControl } from './contact-book-gear.js';
import { slack as slackBridge } from '../bridge.js';

let _el = null;
let _open = false;
let _tab = 'dealers'; // 'dealers' | 'sites' | 'people'
const _views = {};
const _roots = {};
let _header = null;   // compact auto-reply control in the panel header
let _gear = null;     // gear drawer (settings moved out of Settings)
let _gearRoot = null;
let _gearOpen = false;

const TABS = [
  { key: 'dealers', label: '\ud83c\udfe2 Dealers' },
  { key: 'sites', label: '\ud83c\udfe0 Sites' },
  { key: 'people', label: '\ud83d\udc65 People' },
];

function _render() {
  if (!_el) return;
  const body = _el.querySelector('.cb-body');
  body.innerHTML = '<div class="cb-tabs">' + TABS.map((t) =>
    '<button class="cb-tab' + (_tab === t.key ? ' active' : '') + '" data-tab="' + t.key + '">' + t.label + '</button>').join('') + '</div>';
  body.appendChild(_roots[_tab]);
  _views[_tab].activate();
}

function _toggle() {
  _open = !_open;
  if (_el) _el.classList.toggle('open', _open);
  if (_open) { _render(); _header.activate(); }
}

function _gearToggle(force) {
  _gearOpen = typeof force === 'boolean' ? force : !_gearOpen;
  _gearRoot.style.display = _gearOpen ? '' : 'none';
  if (_gearOpen) _gear.activate();
}

export function init() {
  if (window.electron && window.electron.on) {
    window.electron.on('contacts:updated', () => { if (_open && _tab === 'people') _views.people.activate(); });
  }

  _el = document.createElement('div');
  _el.className = 'cb-panel';
  _el.innerHTML = `
    <div class="cb-header">
      <span class="cb-header-title">📇 Contact Book</span>
      <span class="cb-header-ar" id="cb-header-ar"></span>
      <button class="cb-close" id="cb-gear" title="Contact Book settings">⚙️</button>
      <button class="cb-close" id="cb-close">✕</button>
    </div>
    <div class="cb-body"></div>
  `;
  document.body.appendChild(_el);

  for (const t of TABS) { _roots[t.key] = document.createElement('div'); _roots[t.key].className = 'cb-' + t.key + '-root'; }
  _views.dealers = createDealersView(_roots.dealers, {
    api: dealerClient, loadLeaflet: loadLeafletLazy, bus,
    copy: (t) => (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.resolve()),
    toast: defaultToast,
  });
  _views.sites = createSitesView(_roots.sites, {
    api: {
      sites: () => dealerClient.sites(),
      getContacts: () => window.contacts.getAll(),
      addContact: (c) => window.contacts.add(c),
      updateContact: (c) => window.contacts.update(c),
    },
    toast: defaultToast,
    onFindDealers: (code) => { _views.dealers.findNearSite(code); _tab = 'dealers'; _render(); },
  });
  _views.people = createPeopleView(_roots.people, {
    api: { contacts: window.contacts, people: window.people, avatars: window.avatars },
    toast: defaultToast,
    onMessage: (c) => { bus.emit('slack:quick-compose', c); if (_open) _toggle(); },
    onEmail: (c) => { bus.emit('contacts:quick-email', c); if (_open) _toggle(); },
  });

  const gearDeps = { slackBridge, contacts: window.contacts, bus, autopilot: window.autopilot, dealers: dealerClient, people: window.people };
  _header = createHeaderControl(_el.querySelector('#cb-header-ar'), gearDeps);
  _gearRoot = document.createElement('div');
  _gearRoot.className = 'cbg-drawer';
  _gearRoot.style.display = 'none';
  _el.appendChild(_gearRoot);
  _gear = createGearView(_gearRoot, Object.assign({ onClose: () => _gearToggle(false) }, gearDeps));
  _el.querySelector('#cb-gear').addEventListener('click', () => _gearToggle());
  if (window.electron && window.electron.on) window.electron.on('contacts:updated', () => { if (_open) _header.activate(); });

  _el.querySelector('#cb-close').addEventListener('click', _toggle);
  // The only shell listener: tab switches. Each tab root has its own delegated listener.
  _el.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (tab && _roots[tab.dataset.tab]) { _tab = tab.dataset.tab; _render(); }
  });
  bus.on('ui:contacts-toggle', _toggle);
}

// Export for @ mention autocomplete
export async function searchContacts(query) {
  if (!window.contacts) return [];
  return window.contacts.search(query);
}
