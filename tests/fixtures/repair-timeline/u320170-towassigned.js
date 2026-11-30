// tests/fixtures/repair-timeline/u320170-towassigned.js — u320170 plus an Uptime Center tow-assignment
// note (MF-1). The wording and shape follow the live 321908 note "… will be towing unit" (11/24 17:12Z):
// the note is posted by the Uptime Center desk, so fu-ledger.sideOfLocation tags it 'dealer'. The Uptime
// Center coordinates the case; the note is not dealer arrival or repair evidence and the unit is still at
// the yard. rowOriginator() is the same note with the "Originator: Uptime Center" location and an
// offsiteFacts event that tags it side 'dealer'.
import * as base from './u320170.js';

export const UNIT = base.UNIT;
export const NOW = base.NOW;
export const TOW_NOTE_AT = Date.parse('2026-11-26T17:30:00Z');
const NOTE_TEXT = 'Current Case \u2014 Mechanics Plus Towing Transport will be towing unit\n\n'
  + 'From:  1132 N Irving St, Allentown, PA 18109\nTo:  TransEdge Truck Centers - Allentown\nETA:  60 mins';
const HEAD = '--- Estimate page comments ---\n';

function _withNote(r, location) {
  const line = '2026-11-26 17:30 Uptime Agent 99 (' + location + '): ' + NOTE_TEXT + '\n';
  r.asistNotes = String(r.asistNotes).replace(HEAD, HEAD + line);
  return r;
}
export function row(over) { return Object.assign(_withNote(base.row(), 'Uptime Center'), over || {}); }
export function rowOriginator(over) {
  const r = _withNote(base.row(), 'Originator: Uptime Center');
  r.offsiteFacts.events.push({ at: '2026-11-26T17:30:00.000Z', author: 'Uptime Agent 99', side: 'dealer', role: null, internal: false, via: 'note' });
  return Object.assign(r, over || {});
}
export const notesStore = base.notesStore;
export const decisivCase = base.decisivCase;
export const apCase = base.apCase;
export const ledger = base.ledger;
export const commitments = base.commitments;
export const followups = base.followups;
