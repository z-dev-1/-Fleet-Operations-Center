// tests/decisiv-draft-template.test.js — the Decisiv UPDATE REQUEST template
// helpers in renderer/src/js/views/relay-actions.js: deterministic facts, the
// NEED gap set, the ai.ask prompt, slot parsing and the redacted final text.
// Synthetic unit data and names only.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../renderer/src/js/components/modal.js', () => ({ default: { show() {}, close() {}, isOpen: () => false } }));
const ra = await import('../renderer/src/js/views/relay-actions.js');

const NOW = new Date(2026, 10, 20, 12, 0).getTime();   // 11/20/2026 12:00 local
const H = 3600000;
const iso = (ms) => new Date(ms).toISOString();
const BASE = {
  equipmentId: 'U100',
  dealerName: 'Example Truck Center',
  savedPrimaryComponent: 'Engine',
  offsiteStage: 'Repair in progress',
  offsiteStageSince: iso(NOW - 50 * H),
  created: iso(NOW - (3 * 24 + 5) * H),
  vendorWorkOrderId: 'RO-5555',
  lifecycleState: 'UNAVAILABLE',
};
const CONTACTS = [{ id: 'x1', name: 'Pat Example' }, { id: 'x2', name: 'Lee Sample' }];

describe('decisivDraftFacts', () => {
  it('fills unit / vendor / component / WO / downtime deterministically', () => {
    const f = ra.decisivDraftFacts(BASE, NOW);
    expect(f).toMatchObject({ unit: 'U100', vendor: 'Example Truck Center', component: 'Engine', vendorWo: 'RO-5555',
      downtimeText: '3 DAYS 5 HOURS', lastStatus: 'Repair in progress', stale: true, etr: null, unavailable: true });
    expect(f.sinceUpdateMs).toBe(50 * H);
  });

  it('vendor / component / WO fallbacks; workDuration when created is missing; timeline date counts as an update', () => {
    const f = ra.decisivDraftFacts({ equipmentId: 'U1', vendor: 'Vendor X', level1: 'Brakes', dealerRo: '777', workDuration: '5 days',
      repairTimeline: '11/19 - dealer called back\n11/10 - opened' }, NOW);
    expect(f).toMatchObject({ vendor: 'Vendor X', component: 'Brakes', vendorWo: '777', downtimeText: '5 DAYS' });
    // VENDOR WO falls back to the Decisiv RO joined from the case cache (F2), after vendorWorkOrderId and dealerRo.
    expect(ra.decisivDraftFacts({ equipmentId: 'U1', decisivRoNumber: '88123' }, NOW).vendorWo).toBe('88123');
    expect(ra.decisivDraftFacts({ equipmentId: 'U1', dealerRo: '777', decisivRoNumber: '88123' }, NOW).vendorWo).toBe('777');
    expect(ra.decisivDraftFacts({ equipmentId: 'U1' }, NOW).vendorWo).toBe(null);
    expect(f.lastUpdateAt).toBe(new Date(2026, 10, 19).getTime());
    expect(ra.decisivDraftFacts({ issueSummary: 'Coolant leak per Jane Doe email $1,200' }, NOW).component).not.toMatch(/\$|1,200/);
  });
});

describe('decisivNeedCandidates (only the gaps)', () => {
  const cands = (u) => ra.decisivNeedCandidates(ra.decisivDraftFacts(Object.assign({}, BASE, u), NOW));
  it('a fresh status with an ETR asks only for the next step', () => {
    expect(cands({ offsiteStageSince: iso(NOW - 2 * H), repairEtc: '2026-11-25' })).toEqual(['NEXT_STEP']);
  });
  it('stale + no ETR -> CURRENT STATUS and ETR', () => {
    expect(cands({})).toEqual(['CURRENT_STATUS', 'ETR', 'NEXT_STEP']);
  });
  it('missed ETR -> ETR (rendered REVISED ETR)', () => {
    expect(cands({ offsiteStageSince: iso(NOW - 2 * H), repairEtc: '2026-11-18' })).toEqual(['ETR', 'NEXT_STEP']);
  });
  it('parts ordered without an ETA or numbers -> PARTS ETA and PART NUMBERS', () => {
    expect(cands({ offsiteStageSince: iso(NOW - 2 * H), repairEtc: '2026-11-25', partsStatus: 'ordered' }))
      .toEqual(['PARTS_ETA', 'PART_NUMBERS', 'NEXT_STEP']);
  });
  it('parts mentioned with no parts status -> PART NUMBERS and PARTS ORDER STATUS; numbers known -> no PART NUMBERS', () => {
    const fresh = { offsiteStageSince: iso(NOW - 2 * H), repairEtc: '2026-11-25' };
    expect(cands(Object.assign({ lifecycleReason: 'PARTS_DELAY' }, fresh))).toEqual(['PART_NUMBERS', 'PARTS_ORDER_STATUS', 'NEXT_STEP']);
    expect(cands(Object.assign({ offsiteStage: 'Waiting on parts', partsStatus: 'arrived', partNumbers: 'A1; B2' }, fresh))).toEqual(['NEXT_STEP']);
  });
});

describe('buildDecisivDraftPrompt', () => {
  it('carries the template, the rules, the candidates and the unit data; stays under 12,000 chars', () => {
    const u = Object.assign({}, BASE, { asistNotes: 'x'.repeat(20000) + ' NEWEST DEALER NOTE', repairTimeline: '11/18 - waiting' });
    const f = ra.decisivDraftFacts(u, NOW);
    const p = ra.buildDecisivDraftPrompt(f, u, ra.decisivNeedCandidates(f));
    expect(p).toContain('UPDATE REQUEST');
    expect(p).toContain('CURRENT_STATUS, ETR, NEXT_STEP');
    expect(p).toMatch(/NEVER write a person's name/);
    expect(p).toContain('NEWEST DEALER NOTE');
    expect(p).toContain('Example Truck Center');
    expect(p.length).toBeLessThan(12000);
  });
});

describe('parseDecisivDraftSlots', () => {
  const CANDS = ['ETR', 'PART_NUMBERS', 'NEXT_STEP'];
  it('parses fenced or prose-wrapped JSON and keeps only candidate NEEDs', () => {
    const t = 'Sure:\n```json\n{"lastStatus":"Waiting on parts","need":["ETR","PARTS_ETA","etr","next step"],"note":"Please provide part numbers."}\n```';
    expect(ra.parseDecisivDraftSlots({ ok: true, text: t }, CANDS)).toEqual({ lastStatus: 'Waiting on parts', need: ['ETR', 'NEXT_STEP'], note: 'Please provide part numbers.' });
    expect(ra.parseDecisivDraftSlots('{"lastStatus":"x","need":[]}', CANDS).need).toEqual(CANDS);
  });
  it('unusable output -> null', () => {
    expect(ra.parseDecisivDraftSlots({ ok: false, error: 'x' }, CANDS)).toBeNull();
    expect(ra.parseDecisivDraftSlots({ ok: true, text: 'no json here' }, CANDS)).toBeNull();
    expect(ra.parseDecisivDraftSlots('{"need":["ETR"]}', CANDS)).toBeNull();
    expect(ra.parseDecisivDraftSlots('{bad json}', CANDS)).toBeNull();
    expect(ra.parseDecisivDraftSlots(null, CANDS)).toBeNull();
  });
});

describe('renderDecisivUpdateRequest', () => {
  it('renders the template in caps with deterministic lines and the chosen NEEDs', () => {
    const f = ra.decisivDraftFacts(BASE, NOW);
    const t = ra.renderDecisivUpdateRequest(f, { lastStatus: 'Repair in progress, engine teardown', need: ['ETR', 'NEXT_STEP'], note: 'Please confirm the ETR.' }, { contacts: CONTACTS });
    const lines = t.split('\n');
    expect(lines[0]).toBe('UPDATE REQUEST - EXAMPLE TRUCK CENTER - U100 - ENGINE');
    expect(lines[1]).toMatch(/^LAST STATUS: REPAIR IN PROGRESS, ENGINE TEARDOWN AS OF \d{2}\/\d{2}$/);
    expect(lines[2]).toBe('NO UPDATE IN 2 DAYS 2 HOURS.');
    expect(lines[3]).toBe('NEED: ETR / NEXT STEP');
    expect(lines[4]).toBe('REASON: UNIT DOWN');
    expect(lines[5]).toBe('DOWNTIME: 3 DAYS 5 HOURS');
    expect(lines[6]).toBe('VENDOR WO: RO-5555');
    expect(lines[7]).toBe('NOTE: PLEASE CONFIRM THE ETR.');
  });

  it('missed ETR -> REVISED ETR and ETR MISSED; urgent; missing WO / downtime lines are omitted; unknowns are UNKNOWN', () => {
    const f = ra.decisivDraftFacts({ equipmentId: 'U2', offsiteStageSince: iso(NOW - 2 * H), repairEtc: '2026-11-18', urgent: 'Yes' }, NOW);
    const t = ra.renderDecisivUpdateRequest(f, { lastStatus: 'In shop', need: ['ETR'], note: '' }, {});
    expect(t).toContain('UPDATE REQUEST - UNKNOWN - U2 - UNKNOWN');
    expect(t).toContain('\nETR MISSED.\n');
    expect(t).toContain('NEED: REVISED ETR');
    expect(t).toContain('REASON: URGENT - UNIT DOWN');
    expect(t).not.toMatch(/VENDOR WO|DOWNTIME|NOTE:|<FILL/);
  });

  it('removes dollar amounts, emails, phones, "per <name> email" and roster names from the AI slots', () => {
    const f = ra.decisivDraftFacts(BASE, NOW);
    const t = ra.renderDecisivUpdateRequest(f, {
      lastStatus: 'Estimate $1,234.56 sent per Jane Doe email',
      need: ['NEXT_STEP'],
      note: 'Pat Example please send part numbers to a.b@example.test or 555-123-4567 so we can help source',
    }, { contacts: CONTACTS });
    expect(t).not.toMatch(/\$|1,234|JANE|DOE|PAT EXAMPLE|@|555-123-4567/);
    expect(t).toContain('UPDATE REQUEST - EXAMPLE TRUCK CENTER - U100 - ENGINE');
    expect(t).toContain('NOTE: PLEASE SEND PART NUMBERS');
    expect(t).toContain('HELP SOURCE');
  });

  it('is capped at ESC_MAX', () => {
    const f = ra.decisivDraftFacts(BASE, NOW);
    const t = ra.renderDecisivUpdateRequest(f, { lastStatus: 'y'.repeat(5000), need: [], note: 'z'.repeat(5000) }, {});
    expect(t.length).toBeLessThanOrEqual(ra.ESC_MAX);
  });
});

describe('followUp option (off-site follow-up §B8.5): legacy byte-identity first', () => {
  // Expected strings produced by the 5138e3a renderDecisivUpdateRequest on the same inputs.
  const PAT = [{ id: 'x1', name: 'Pat Example' }];
  const SLOTS = { lastStatus: 'Pat Example says in repair $500', need: ['ETR'], note: 'call 555-123-4567' };
  it('renderDecisivUpdateRequest(facts, slots, { contacts }) is byte-identical to 5138e3a', () => {
    const f = ra.decisivDraftFacts(BASE, NOW);
    expect(ra.renderDecisivUpdateRequest(f, {}, { contacts: PAT })).toBe('UPDATE REQUEST - EXAMPLE TRUCK CENTER - U100 - ENGINE\nLAST STATUS: REPAIR IN PROGRESS AS OF 11/18\nNO UPDATE IN 2 DAYS 2 HOURS.\nNEED: CURRENT STATUS / ETR / NEXT STEP\nREASON: UNIT DOWN\nDOWNTIME: 3 DAYS 5 HOURS\nVENDOR WO: RO-5555');
    expect(ra.renderDecisivUpdateRequest(f, SLOTS, { contacts: PAT })).toBe('UPDATE REQUEST - EXAMPLE TRUCK CENTER - U100 - ENGINE\nLAST STATUS: SAYS IN REPAIR AS OF 11/18\nNO UPDATE IN 2 DAYS 2 HOURS.\nNEED: ETR\nREASON: UNIT DOWN\nDOWNTIME: 3 DAYS 5 HOURS\nVENDOR WO: RO-5555\nNOTE: CALL');
    const f2 = ra.decisivDraftFacts({ equipmentId: 'U2', repairEtc: '2026-11-18', partsStatus: 'ordered', urgent: true }, NOW);
    expect(ra.renderDecisivUpdateRequest(f2, {}, { contacts: PAT })).toBe('UPDATE REQUEST - UNKNOWN - U2 - UNKNOWN\nLAST STATUS: UNKNOWN\nETR MISSED.\nNEED: CURRENT STATUS / REVISED ETR / PARTS ETA / PART NUMBERS / NEXT STEP\nREASON: URGENT - UNIT DOWN');
    expect(ra.renderDecisivUpdateRequest(ra.decisivDraftFacts({}, NOW), {})).toBe('UPDATE REQUEST - UNKNOWN - UNKNOWN - UNKNOWN\nLAST STATUS: UNKNOWN\nNEED: CURRENT STATUS / ETR / NEXT STEP\nREASON: UNIT DOWN');
  });
  it('an invalid followUp (not a plain object, unknown templateId) runs the legacy path', () => {
    const f = ra.decisivDraftFacts(BASE, NOW);
    const legacy = ra.renderDecisivUpdateRequest(f, {}, { contacts: PAT });
    expect(ra.renderDecisivUpdateRequest(f, {}, { contacts: PAT, followUp: { templateId: 'NOPE' } })).toBe(legacy);
    expect(ra.renderDecisivUpdateRequest(f, {}, { contacts: PAT, followUp: 'STATUS_CHECK' })).toBe(legacy);
    expect(ra.renderDecisivUpdateRequest(f, {}, { contacts: PAT, followUp: null })).toBe(legacy);
  });
  it('renderFollowUpText(id, ...) equals renderDecisivUpdateRequest(..., { followUp: { templateId: id } })', () => {
    const facts = { unit: 'U100', dealerName: 'Example Truck Center', etr: '2026-12-10', caseNo: '21500001', ro: '55', downtimeDays: 4 };
    const asks = [{ key: 'ON_TRACK', text: 'CONFIRM REPAIR STILL ON TRACK FOR 12/10 ETR' }];
    const a = ra.renderFollowUpText('STATUS_CHECK', facts, {}, { asks, contacts: PAT });
    expect(a).toBe(ra.renderDecisivUpdateRequest(facts, {}, { contacts: PAT, followUp: { templateId: 'STATUS_CHECK', asks } }));
    expect(a.split('\n')[0]).toBe('STATUS CHECK - EXAMPLE TRUCK CENTER - U100');
  });
  it('followUpComposerFacts: scalars only, internal keys dropped, parts ids validated (<= 3), live caseId replaces caseNo', () => {
    const item = { facts: {
      unit: 'U100', caseNo: '21500001', downtimeDays: 4, etrMissed: false, serviceUrl: 'https://aap.example/x', signals: ['url'], lifecycleState: 'Unavailable',
      partNumbers: ['AB-1', 'CD_2+3', 'bad id', 'X'.repeat(41), 'EF-4', 'GH-5'], orderNumbers: 'not-an-array', nested: { a: 1 }, long: 'z'.repeat(121),
    } };
    const f = ra.followUpComposerFacts(item, { caseId: '21509999' });
    expect(f).toEqual({ unit: 'U100', caseNo: '21509999', downtimeDays: 4, etrMissed: false, partNumbers: ['AB-1', 'CD_2+3', 'EF-4'] });
    expect(ra.followUpComposerFacts(null)).toEqual({});
    expect(ra.followUpComposerFacts(item).caseNo).toBe('21500001');
  });
});
