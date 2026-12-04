// dealer-client.js — thin wrapper over window.dealers (preload expose('dealers')).
// Every call resolves to {ok:false, code} instead of throwing, so views can render a message.

function _api() {
  return typeof window !== 'undefined' && window.dealers ? window.dealers : null;
}

async function _call(name, arg) {
  const api = _api();
  if (!api || typeof api[name] !== 'function') return { ok: false, code: 'UNAVAILABLE' };
  try {
    return await api[name](arg);
  } catch (e) {
    return { ok: false, code: 'IPC_ERROR' };
  }
}

export const dealerClient = {
  status: () => _call('status'),
  refresh: (force) => _call('refresh', { force: force === true }),
  search: (query) => _call('search', query),
  sites: () => _call('sites'),
  setFlag: (o) => _call('setFlag', o),
  getFlags: () => _call('getFlags'),
  getSettings: () => _call('getSettings'),
  saveSettings: (o) => _call('saveSettings', o),
  pickForUnit: (unitId) => _call('pickForUnit', { unitId }),
  pickResult: (followupId) => _call('pickResult', { followupId }),
  recomputePick: (followupId) => _call('recomputePick', { followupId }),
  setPick: (unitId, dealerName) => _call('setPick', { unitId, dealerName }),
  clearPick: (unitId) => _call('clearPick', { unitId }),
  units: () => _call('units'),
  ticketPreview: (o) => _call('ticketPreview', o),
  setTicketOption: (o) => _call('setTicketOption', o),
  byName: (name, siteCode) => _call('byName', siteCode ? { name, siteCode } : { name }),
  siteInfo: (siteCode) => _call('siteInfo', { siteCode }),
  legacyVendors: (siteCode, unitType) => _call('legacyVendors', unitType ? { siteCode, unitType } : { siteCode }),
};

export default dealerClient;
