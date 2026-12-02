// tests/followup-ledger.test.js — last messages on both sides, our-text parsing, fingerprints
// (MF-2), the §B6.4 dedupe rules (MF-3), parts ETA (MF-4), the Relay message join and the
// parity of the local copies. Synthetic data only.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const L = require('../src/autopilot/fu-ledger');
const OT = require('../src/autopilot/offsite-truth');
const A = require('../src/autopilot/fu-asks');
const X = require('../src/repair-intel/wo-extract');
const EV = require('../src/dbr/fleet-dbr-evidence');
const RAD = require('../src/writes/relay-action-draft');

const H = 3600e3;
const at = (d, h = 10, m = 0) => new Date(2026, 10, d, h, m).getTime();
const iso = (ms) => new Date(ms).toISOString();
const utcLine = (ms, who, text) => iso(ms).slice(0, 16).replace('T', ' ') + ' ' + who + ': ' + text;
const NOW = at(28, 12);
const EP = { startMs: at(10, 8) };
const EK = 'wr-1:900100';
const DEALER = 'Pat Advisor (Example Truck Center)';
const US1 = 'Sam Coordinator (Amazon Logistics)';
const US2 = 'Lee Team (Amazon Fleet Support)';
const base = (extra) => Object.assign({ equipmentId: 'U100', workRequestId: 'wr-1', created: iso(EP.startMs), dealerName: 'Example Truck Center',
  offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] } }, extra || {});
const res = (row) => OT.resolveOffsiteTruth({ row, now: NOW, episode: EP });
const lm = (row, ledger) => L.lastMessages({ row, ledger: ledger || [], now: NOW, episode: EP, resolver: res(row), episodeKey: EK });
const rel = (ms, author, side) => ({ at: iso(ms), author, side, role: null, internal: false, via: 'comment' });
const md = (ms) => { const d = new Date(ms); return (d.getMonth() + 1) + '/' + d.getDate(); };

describe('lastMessages (both sides)', () => {
  const notes = [
    utcLine(at(24), DEALER, 'Unit is in the bay, diag today'),
    utcLine(at(25), US1, 'Can you provide an ETR and a status update?'),
    utcLine(at(26), US2, 'Following up: any ETR?'),
  ].join('\n');
  const conv = md(at(26, 9)) + ' - fasuser1: OFFSITE - EXAMPLE TRUCK - U100 | ETR: 12/01\n' + md(at(26, 14)) + ' - COX: will follow up Thursday';
  const row = base({ asistNotes: notes, fullConversation: conv, relayFacts: { facts: [], events: [rel(at(26, 9), 'fasuser1', 'amazon'), rel(at(26, 14), 'COX', 'vendor')] } });
  it('decisiv ours/theirs and relay ours/theirs', () => {
    const r = lm(row);
    expect(r.decisiv.ours).toMatchObject({ at: Date.parse(iso(at(26)).slice(0, 16) + ':00Z') });
    expect(r.decisiv.theirs).toMatchObject({ side: 'dealer', isUpdate: true, isQuestion: false });
    expect(r.relay.ours).toMatchObject({ at: at(26, 9), facts: { etr: '2026-12-01' } });
    expect(r.relay.theirs).toMatchObject({ at: at(26, 14), side: 'vendor' });
  });
  it('several Amazon askers after the last dealer update -> one openAsk with n = 2', () => {
    const r = lm(row);
    expect(r.openAsk.n).toBe(2);
    expect(r.openAsk.keys).toEqual(expect.arrayContaining(['ETR', 'CURRENT_STATUS']));
  });
  it('pending / sent ledger rows count as ours; thread rows are not counted twice', () => {
    const led = [{ channel: 'decisiv', what: 'asks', keys_json: '["PARTS_ETA"]', status: 'pending', source: 'write_gate', source_ref: 'w1', at: at(27), episode_key: EK }];
    const r = lm(row, led.concat(L.threadLedgerRows(row, { unit: 'U100', episodeKey: EK, episode: EP, now: NOW })));
    expect(r.decisiv.ours.asks).toEqual(['PARTS_ETA']);
    expect(r.openAsk.n).toBe(3);
  });
});

describe('parseOurText', () => {
  const ids = ['UPDATE_REQUEST', 'UPDATE_REQUEST_REVISED', 'STATUS_CHECK', 'ETR_CONFIRMATION', 'FOLLOW_UP', 'PARTS_UPDATE_REQUEST', 'CONFIRMATION_NEEDED'];
  const facts = { unit: 'U100', dealerName: 'EXAMPLE TRUCK', component: 'ENGINE', etr: '2026-11-30', stage: 'repair', stageLabel: 'IN REPAIR',
    partsStatus: 'ordered', partNumbers: ['AB-1'], downtimeDays: 9, caseNo: '21500001', ro: '55' };
  for (const id of ids) {
    it(id + ': rendered asks parse back to the same keys and the template id', () => {
      const asks = A.buildAsks(id, { facts, now: NOW, confirmAsks: [{ field: 'etr', text: 'DECISIV SHOWS ETR 11/30, OUR NOTES SHOW ETR 12/02 (11/27)' }] });
      const text = RAD.renderUpdateRequest(facts, {}, { followUp: { templateId: id, asks, confirmAsks: [{ text: 'DECISIV SHOWS ETR 11/30, OUR NOTES SHOW ETR 12/02 (11/27)' }] } }).text;
      const p = L.parseOurText(text);
      expect(p.template).toBe(id === 'UPDATE_REQUEST_REVISED' ? 'UPDATE_REQUEST' : id);
      expect(p.asks.slice().sort()).toEqual(asks.map((a) => a.key).sort());
    });
  }
  it('legacy NEED: A / B and the Decisiv composer text', () => {
    expect(L.parseOurText('UPDATE REQUEST - X - U1 - Y\nNEED: CURRENT STATUS / ETR / PARTS ETA\nREASON: UNIT DOWN').asks).toEqual(['CURRENT_STATUS', 'PARTS_ETA', 'ETR']);
    expect(L.parseOurText('NEED: REVISED ETR / PART NUMBERS / NEXT STEP').asks.sort()).toEqual(['CURRENT_STATUS', 'PART_NUMBERS', 'REVISED_ETR']);
  });
  it('free-text cues when there is no NEED block; fingerprints are stable under rewording', () => {
    const a = L.parseOurText('Good morning, can you send the ETR and a status update?').asks;
    const b = L.parseOurText('Please provide an update on progress and the completion date').asks;
    expect(L.asksFp(a)).toBe(L.asksFp(b));
  });
  it('OFFSITE template facts (| ETR: MM/DD, parts words)', () => {
    expect(L.parseOurText('OFFSITE - X - U1 - EST APPROVED AS OF 11/26 | NOTES: PARTS ORDERED | ETR: 12/04', { at: NOW }).facts)
      .toEqual({ etr: '2026-12-04', partsStatus: 'ordered' });
    expect(L.isOffsiteEcho('OFFSITE - X - U1')).toBe(true);
    expect(L.isOffsiteEcho('Per dealer 11/27: OFFSITE - X')).toBe(false);
  });
});

describe('fingerprints (MF-2)', () => {
  const item = { action: 'updateRequest', template: 'STATUS_CHECK', asks: [{ key: 'ON_TRACK' }], facts: { etr: '2026-12-10' } };
  it('same asks, different cycleAt -> different fp; same cycle -> same fp', () => {
    const a = L.itemFp(item, { episodeKey: EK, cycleAt: at(25) });
    expect(L.itemFp(item, { episodeKey: EK, cycleAt: at(25) })).toBe(a);
    expect(L.itemFp(item, { episodeKey: EK, cycleAt: at(27) })).not.toBe(a);
    expect(L.itemFp(Object.assign({}, item, { action: 'proposalText' }), { episodeKey: EK, cycleAt: at(27) }))
      .not.toBe(L.itemFp(Object.assign({}, item, { action: 'proposalText' }), { episodeKey: EK, cycleAt: at(25) }));
  });
  it('FEAT-1: updateRequestRelay uses the repeat cycle like updateRequest (ETR_CONFIRMATION excepted)', () => {
    const r = Object.assign({}, item, { action: 'updateRequestRelay' });
    expect(L.itemFp(r, { episodeKey: EK, cycleAt: at(25) })).toBe(L.itemFp(r, { episodeKey: EK, cycleAt: at(25) }));
    expect(L.itemFp(r, { episodeKey: EK, cycleAt: at(27) })).not.toBe(L.itemFp(r, { episodeKey: EK, cycleAt: at(25) }));
    expect(L.itemFp(r, { episodeKey: EK, cycleAt: at(25) })).not.toBe(L.itemFp(item, { episodeKey: EK, cycleAt: at(25) }));
    const e = Object.assign({}, r, { template: 'ETR_CONFIRMATION' });
    expect(L.itemFp(e, { episodeKey: EK, cycleAt: at(25) })).toBe(L.itemFp(e, { episodeKey: EK, cycleAt: at(27) }));
  });
  it('ETR_CONFIRMATION with the same ETR -> same fp regardless of cycle; a new ETR -> new fp', () => {
    const e = { action: 'updateRequest', template: 'ETR_CONFIRMATION', asks: [{ key: 'ETR_CONFIRM' }], facts: { etr: '2026-11-30' } };
    expect(L.itemFp(e, { episodeKey: EK, cycleAt: at(25) })).toBe(L.itemFp(e, { episodeKey: EK, cycleAt: at(27) }));
    expect(L.itemFp(Object.assign({}, e, { facts: { etr: '2026-12-01' } }), { episodeKey: EK, cycleAt: at(25) })).not.toBe(L.itemFp(e, { episodeKey: EK, cycleAt: at(25) }));
  });
  it('the offsiteUpdate fingerprint is the normalized facts only', () => {
    const n = { stage: 'repair', etr: '2026-12-01', partsStatus: null, partsEta: null, partNumbers: [], ro: null, ready: false };
    const o = { action: 'offsiteUpdate', template: 'OFFSITE_UPDATE', norm: n, facts: { etr: '2026-12-01' } };
    expect(L.itemFp(o, { episodeKey: EK, cycleAt: 1 })).toBe(L.itemFp(o, { episodeKey: EK, cycleAt: 2 }));
    expect(L.factsFp(n)).toBe(L.factsFp(Object.assign({}, n)));
  });
});

describe('dedupe rules (§B6.4, MF-3)', () => {
  const row = base({ asistNotes: [utcLine(at(24), DEALER, 'In diag'), utcLine(at(27), US1, 'NEED: ETR')].join('\n') });
  const dd = (o) => L.dedupeAsks(Object.assign({ keys: ['ETR'], template: 'UPDATE_REQUEST', ledger: [], last: lm(row), resolver: res(row), now: NOW, cfg: {}, episodeKey: EK }, o));
  it('rule 1: a pending write-gate ledger row with the same asksFp -> DUPLICATE_PENDING; an autopilot-source pending row does not', () => {
    const wg = { channel: 'decisiv', fp: L.asksFp(['ETR']), status: 'pending', source: 'write_gate', source_ref: 'w1', at: at(28, 9), episode_key: EK };
    expect(dd({ ledger: [wg] }).gate).toBe('DUPLICATE_PENDING');
    expect(dd({ ledger: [Object.assign({}, wg, { source: 'autopilot' })], now: at(30, 12) }).gate).toBe(null);
  });
  it('rule 2: dismissed with the same asksFp suppresses until an off-site update after it', () => {
    const dis = { channel: 'decisiv', fp: L.asksFp(['ETR']), status: 'dismissed', source: 'autopilot', source_ref: 'f1', at: at(23), episode_key: EK };
    expect(dd({ ledger: [Object.assign({}, dis, { at: at(25) })] }).gate).toBe('DISMISSED');
    expect(dd({ ledger: [dis], now: at(30, 12) }).gate).toBe(null);
  });
  it('rule 3: a key the dealer answered after our last ask is dropped; nothing left -> ANSWERED', () => {
    const r2 = base({ asistNotes: [utcLine(at(25), US1, 'NEED: ETR'), utcLine(at(26), DEALER, 'ETR 12/04')].join('\n'),
      offsiteFacts: { facts: [{ kind: 'etcMention', etcKind: 'repairCompletion', value: '2026-12-04', at: iso(Date.parse(iso(at(26)).slice(0, 16) + ':00Z')), source: 'decisiv', side: 'dealer' }], events: [] } });
    expect(L.dedupeAsks({ keys: ['ETR'], template: 'UPDATE_REQUEST', last: lm(r2), resolver: res(r2), now: NOW, episodeKey: EK }).gate).toBe('ANSWERED');
    const r = L.dedupeAsks({ keys: ['ETR', 'PARTS_ETA'], template: 'UPDATE_REQUEST', last: lm(r2), resolver: res(r2), now: NOW, episodeKey: EK });
    expect(r.keys).toEqual(['PARTS_ETA']);
  });
  it('rule 4: an overlapping open ask < 48 h old -> OUR_NOTE_COOLDOWN; FOLLOW_UP is exempt', () => {
    expect(dd({}).gate).toBe('OUR_NOTE_COOLDOWN');
    expect(dd({ template: 'FOLLOW_UP' }).gate).toBe(null);
    expect(dd({ now: at(29, 11) }).gate).toBe(null);
  });
  it('rule 4: ETR_CONFIRMATION on the day before the ETR is exempt', () => {
    expect(dd({ keys: ['ETR_CONFIRM', 'ETR'], template: 'ETR_CONFIRMATION', etrYmd: '2026-11-29' }).gate).toBe(null);
    expect(dd({ keys: ['ETR_CONFIRM', 'ETR'], template: 'ETR_CONFIRMATION', etrYmd: '2026-11-30' }).gate).toBe('OUR_NOTE_COOLDOWN');
  });
  it('rule 5: repeat line n = 2 / 3 / 4+ when the open ask overlaps', () => {
    const repeatFor = (n) => {
      const notes = [utcLine(at(20), DEALER, 'In diag')];
      for (let i = 0; i < n; i++) notes.push(utcLine(at(21 + i), US1, 'NEED: ETR'));
      const r = base({ asistNotes: notes.join('\n') });
      return L.dedupeAsks({ keys: ['ETR'], template: 'UPDATE_REQUEST', last: lm(r), resolver: res(r), now: at(28, 12), episodeKey: EK }).repeat;
    };
    const line = (rep) => RAD.renderUpdateRequest({ unit: 'U1' }, {}, { followUp: { templateId: 'UPDATE_REQUEST', asks: [{ key: 'ETR', text: 'ETR' }], repeat: rep } }).text.split('\n')[1];
    expect(repeatFor(1).n).toBe(2);
    expect(line(repeatFor(1))).toBe('2ND REQUEST - LAST ASKED 11/21');
    expect(line(repeatFor(2))).toMatch(/^3RD REQUEST/);
    expect(line(repeatFor(3))).toMatch(/^4TH\+ REQUEST/);
    expect(line(repeatFor(5))).toMatch(/^4TH\+ REQUEST/);
  });
});

describe('Offsite Update gate', () => {
  const offEtr = (ymd, t) => ({ kind: 'etcMention', etcKind: 'repairCompletion', value: ymd, at: iso(t), source: 'decisiv', side: 'dealer' });
  const mk = (relayEtr) => {
    const r = base({ offsiteFacts: { facts: [offEtr('2026-12-04', at(27))], events: [] },
      fullConversation: md(at(26, 9)) + ' - fasuser1: OFFSITE - EXAMPLE TRUCK - U100 | ETR: ' + relayEtr,
      relayFacts: { facts: [], events: [rel(at(26, 9), 'fasuser1', 'amazon')] } });
    return r;
  };
  const gate = (row, ledger) => {
    const resolver = res(row);
    return L.offsiteUpdateGate({ resolver, norm: L.normalizeFacts(resolver, {}), last: lm(row, ledger), ledger: ledger || [], episodeKey: EK });
  };
  it('staged when a fact differs from our last Relay comment and is newer', () => {
    expect(gate(mk('12/01'))).toMatchObject({ stage: true, fields: ['etr'] });
  });
  it('not staged when the normalized facts equal our last Relay comment -> RELAY_CURRENT', () => {
    expect(gate(mk('12/04'))).toMatchObject({ stage: false, relayGate: 'RELAY_CURRENT' });
  });
  it('no off-site update newer than our comment -> NO_NEW_OFFSITE_FACTS; a pending Relay ledger row with the same fp -> RELAY_CURRENT', () => {
    const r = mk('12/01');
    r.fullConversation = md(at(27, 15)) + ' - fasuser1: OFFSITE - X - U100 | ETR: 12/01';
    r.relayFacts.events = [rel(at(27, 15), 'fasuser1', 'amazon')];
    expect(gate(r).relayGate).toBe('NO_NEW_OFFSITE_FACTS');
    const r2 = mk('12/01');
    const norm = L.normalizeFacts(res(r2), {});
    const led = [{ channel: 'relay', what: 'facts', fp: L.factsFp(norm), facts_json: JSON.stringify(norm), status: 'pending', source: 'write_gate', source_ref: 'w2', at: at(26, 12), episode_key: EK }];
    expect(gate(r2, led).relayGate).toBe('RELAY_CURRENT');
  });
  it('an echo does not reset lastDealerUpdateAt but still counts as Relay ours', () => {
    const r = base({ offsiteFacts: { facts: [offEtr('2026-12-04', at(25))], events: [] },
      fullConversation: md(at(26, 9)) + ' - fasuser1: OFFSITE - X - U100 | ETR: 12/04',
      relayFacts: { facts: [{ kind: 'etcMention', etcKind: 'repairCompletion', value: '2026-12-04', at: iso(at(26, 9)), source: 'relaygarage/fas', side: 'amazon', via: 'comment' }],
        events: [rel(at(26, 9), 'fasuser1', 'amazon')] } });
    expect(res(r).lastRelayClaimAt).toBe(null);
    expect(lm(r).relay.ours.at).toBe(at(26, 9));
  });
});

describe('Relay message join and local copies', () => {
  it('same date + author -> event at and side; two same-day comments by one author -> in order; no event -> 12:00 fallback', () => {
    const conv = ['11/26 - fasuser1: first', '11/26 - fasuser1: second', '11/27 - COX: vendor note'].join('\n');
    const row = base({ fullConversation: conv, relayFacts: { facts: [], events: [rel(at(26, 8), 'fasuser1', 'amazon'), rel(at(26, 15), 'fasuser1', 'amazon')] } });
    const m = L.relayMessages(row, { now: NOW, episode: EP });
    expect(m.map((x) => [x.text, x.at, x.side, x.atFallback])).toEqual([
      ['first', at(26, 8), 'amazon', false], ['second', at(26, 15), 'amazon', false], ['vendor note', at(27, 12), 'vendor', true],
    ]);
  });
  it('FEAT-2: internal comes from the matched relayFacts event; no event or no flag -> null; isExternalVendorMsg', () => {
    const conv = ['11/26 - COX: shared note', '11/26 - COX: internal note', '11/27 - RelayGarage: Please confirm', '11/27 - KOONER: no event'].join('\n');
    const ev = [rel(at(26, 8), 'COX', 'vendor'), Object.assign(rel(at(26, 15), 'COX', 'vendor'), { internal: true }), rel(at(27, 9), 'RelayGarage', 'system')];
    const m = L.relayMessages(base({ fullConversation: conv, relayFacts: { facts: [], events: ev } }), { now: NOW, episode: EP });
    expect(m.map((x) => [x.text, x.side, x.internal])).toEqual([
      ['shared note', 'vendor', false], ['internal note', 'vendor', true], ['Please confirm', 'system', false], ['no event', 'vendor', null],
    ]);
    expect(m.map(L.isExternalVendorMsg)).toEqual([true, false, false, false]);
    const noFlag = Object.assign(rel(at(26, 8), 'COX', 'vendor'));
    delete noFlag.internal;
    expect(L.relayMessages(base({ fullConversation: '11/26 - COX: x', relayFacts: { facts: [], events: [noFlag] } }), { now: NOW, episode: EP })[0].internal).toBe(null);
    expect(L.isExternalVendorMsg({ side: 'vendor', internal: false, phase: 'tow' })).toBe(false);
    expect(L.isExternalVendorMsg({ side: 'amazon', internal: false })).toBe(false);
    expect(L.isExternalVendorMsg(null)).toBe(false);
  });
  it('messageForFact: within 60 s, or the single Amazon message of a fallback-dated day', () => {
    const msgs = [{ at: at(26, 9), side: 'amazon', atFallback: false }, { at: at(27, 12), side: 'amazon', atFallback: true }];
    expect(L.messageForFact({ at: iso(at(26, 9) + 30e3) }, msgs)).toBe(msgs[0]);
    expect(L.messageForFact({ at: iso(at(26, 9) + 120e3) }, msgs)).toBe(null);
    expect(L.messageForFact({ at: iso(at(27, 16)) }, msgs)).toBe(msgs[1]);
  });
  it('_conversationEntries parity with fleet-dbr-evidence.conversationEntries', () => {
    const fixtures = [
      'Conversation\n11/26 - fasuser1: OFFSITE - X - U1\nNOTES: parts\n11/27 - COX: will follow up Thursday',
      '11/20/2026 - Fleet Ops Center: yard location update\n11/21 - TA: done',
      'just an undated blob of text',
      '- fasuser2: dash entry\n11/22 - fasuser2: dash entry',
      '',
    ];
    for (const f of fixtures) expect(L._conversationEntries(f)).toEqual(EV.conversationEntries(f));
  });
  it('_classifyRelayAuthor parity with wo-extract.classifyRelayAuthor', () => {
    for (const a of ['RelayGarage', 'Fleet Ops Center', 'COX', 'TA', 'KWNE', 'fasuser1', 'Jane Doe', '', 'ACME_1', 'Example Vendor'])
      expect(L._classifyRelayAuthor(a, { vendor: 'Example Vendor' })).toEqual(X.classifyRelayAuthor(a, { vendor: 'Example Vendor' }));
  });
  it('four distinct source_refs: same-minute notes on two units, and two teams on one unit', () => {
    const t = at(26, 9);
    const n1 = base({ asistNotes: [utcLine(t, US1, 'NEED: ETR'), utcLine(t, US2, 'NEED: PARTS ETA')].join('\n') });
    const n2 = base({ equipmentId: 'U200', asistNotes: [utcLine(t, US1, 'NEED: ETR'), utcLine(t, US2, 'NEED: PARTS ETA')].join('\n') });
    const refs = L.threadLedgerRows(n1, { episode: EP, now: NOW }).concat(L.threadLedgerRows(n2, { episode: EP, now: NOW })).map((r) => r.source_ref);
    expect(refs).toHaveLength(4);
    expect(new Set(refs).size).toBe(4);
    expect(refs[0]).toMatch(/^note:U100:\d+:[0-9a-f]{8}$/);
  });
});

describe('parts ETA (MF-4)', () => {
  const note = (text) => X.extractDecisivNotes([{ id: 1, created_at: iso(at(25, 10)), from: { name: 'Pat', location: 'Example Truck Center', groupId: -1 }, message: text }],
    { now: NOW, wrCreatedAt: iso(EP.startMs) });
  it('dealer "parts ETA 12/03" with parts ordered -> partsEta set, no PARTS_ETA ask, no parts risk', () => {
    const blk = note('Parts have been ordered. Parts ETA 12/03.');
    const row = base({ offsiteFacts: blk });
    const eta = A.partsEtaOf({ row, episode: EP, now: NOW });
    expect(eta).toMatchObject({ ymd: '2026-12-03' });
    const r = res(row);
    expect(r.fields.parts.value).toBe('ordered');
    const facts = { partsStatus: 'ordered', partsEta: eta.ymd, partNumbers: ['AB-1'], orderNumbers: ['1234567'], etr: '2026-12-10' };
    expect(A.buildAsks('STATUS_CHECK', { facts, now: NOW }).map((a) => a.key)).not.toContain('PARTS_ETA');
    expect(A.chooseTemplate({ facts, now: NOW, lastDealerAt: at(27, 9) }).watch.reason).toBe('FAR_ETR_QUIET');
  });
  it('leadTime "3-5 days" alone -> partsEta null; row.partsEta only when nothing dated exists', () => {
    const blk = note('Expected 3-5 days lead time on that part.');
    expect(blk.facts.some((f) => f.kind === 'leadTime')).toBe(true);
    expect(A.partsEtaOf({ row: base({ offsiteFacts: blk }), episode: EP, now: NOW })).toBe(null);
    expect(A.partsEtaOf({ row: base({ offsiteFacts: blk, partsEta: '2026-12-09' }), episode: EP, now: NOW })).toMatchObject({ ymd: '2026-12-09', at: null });
    expect(A.partsEtaOf({ row: base({ offsiteFacts: note('Parts ETA 12/03.'), partsEta: '2026-12-09' }), episode: EP, now: NOW }).ymd).toBe('2026-12-03');
  });
  it('PARTS_ETA is answered only by a parts-ETA fact newer than our last ask of it', () => {
    const row = base({ asistNotes: [utcLine(at(20), DEALER, 'diag'), utcLine(at(24), US1, 'NEED: PARTS ETA')].join('\n') });
    const last = lm(row);
    const go = (facts) => L.dedupeAsks({ keys: ['PARTS_ETA'], template: 'PARTS_UPDATE_REQUEST', last, resolver: res(row), now: NOW, episodeKey: EK, partsEtaFacts: facts }).gate;
    expect(go([{ ymd: '2026-12-03', at: at(25) }])).toBe('ANSWERED');
    expect(go([{ ymd: '2026-12-03', at: at(23) }])).toBe(null);
  });
});
