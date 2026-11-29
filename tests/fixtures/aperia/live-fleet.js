// tests/fixtures/aperia/live-fleet.js — the user's live fleet combos (domicileSite|operator = units, 2026-11-28)
// as fleet rows with placeholder unit ids, plus the live Aperia account ids (user probe #3).
export const LIVE_COMBOS = [
  ['ABE40', 'AGNLI', 1], ['ABE40', 'AZNG', 3], ['ABE40', 'EOFE', 2], ['ABE40', 'SAPB', 32], ['ABE40', 'TUZR', 42],
  ['AVP40', 'AGNLI', 7], ['AVP40', 'AZNG', 25], ['AVP40', 'YTSC', 12], ['BUF', 'AZNG', 3], ['EOFE01', 'AZNG', 1],
  ['EOFE01', 'EOFE', 12], ['EWR40', 'TUZR', 1], ['EWR45', 'SAPB', 9], ['HBD1', 'AKJJI', 10], ['MIMY01', 'MIMY', 13],
  ['MIMY01', 'YTSC', 2], ['PHL40', 'TUZR', 28], ['ROC5', 'AUVTE', 29], ['SHIL01', 'AZNG', 2], ['SHIL01', 'SHIL', 13],
  ['SHIL01', 'UNNE', 1], ['UNNE01', 'UNNE', 12],
];

/** unitId(dom, op, i) -> a placeholder unit id unique per combo. */
export const unitId = (dom, op, i) => dom + op + 'U' + i;

export const LIVE_ROWS = LIVE_COMBOS.flatMap(([dom, op, n]) =>
  Array.from({ length: n }, (_, i) => ({ equipmentId: unitId(dom, op, i), domicileSite: dom, operator: op })));

// Live account ids (exact name match). BUF has no Aperia account.
export const LIVE_ACCOUNTS = {
  ABE40: [25102, 78], AVP40: [25075, 40], PHL40: [25114, 102], ROC5: [25315, 29], EWR40: [25058, 388], EWR45: [25167, 121],
  HBD1: [25194, 10], EOFE01: [25326, 11], MIMY01: [25361, 15], SHIL01: [25373, 14], UNNE01: [25368, 12],
};
