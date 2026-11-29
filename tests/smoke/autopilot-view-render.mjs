// tests/smoke/autopilot-view-render.mjs — mounts the real Autopilot view with the Part C fixture data
// (tests/fixtures/autopilot/board-fixture.js) and exposes window.__ap for autopilot-view-render.cjs.
import { init } from '../../renderer/src/js/views/autopilot.js';
import { boardFixture, statusFixture, fleetRows, casesFixture, caseFixture } from '../fixtures/autopilot/board-fixture.js';

const now = Date.now();
const status = statusFixture(now);
const board = boardFixture(now);
const ok = (v) => async () => v;
const api = {
  status: ok(status),
  followups: ok(board),
  coverage: ok({ ok: true, pass: null, reconcileOk: true, groups: { queued: 0, active: 1, scheduled: 4, waiting: 1, review: 1 }, queue: {}, ai: { callsToday: 12, cap: 1000 }, sources: {} }),
  units: ok({ ok: true, total: 2, items: [
    { unit_id: 'B13014', eligibility: 'POWER_ELIGIBLE', equipment_class: 'tractor', coverage: 'case_open', domicile: 'ABE40', operator: 'Example Carrier', owner: 'Example Owner', followUps: [board.items[1]], followUpGate: board.gates[2] },
    { unit_id: '341002', eligibility: 'POWER_ELIGIBLE', equipment_class: 'tractor', coverage: 'case_open', domicile: 'ABE40', operator: 'Example Carrier', owner: 'Example Owner', case_id: 'ap_00000000000000c6', followUps: [], followUpGate: null },
  ] }),
  cases: ok(casesFixture()),
  getCase: ok(caseFixture(now)),
  setConfig: async () => ({ ok: true }),
  control: async () => ({ ok: true }),
  review: async () => ({ ok: true }),
  harnessRun: async () => ({ ok: true }),
  deepInvestigate: async () => ({ ok: true }),
  onChanged: () => () => {},
};
const noop = async () => {};
const handle = init(document.getElementById('views'), {
  addTab() {}, api, window, state: { get: () => ({ fleet: { rows: fleetRows() } }) },
  toast: { show() {} }, modal: { show() {}, close() {} }, openUrl() {},
  openDecisivReplyModal: noop, openCommentModal: noop, openDtnaCommentModal: noop,
});
handle.show();
window.__ap = { handle, ready: true };
