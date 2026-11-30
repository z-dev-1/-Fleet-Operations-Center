// tests/aperia-account-scope.test.js — the scoped fetch (src/aperia/account-scope.js + client.js wiring +
// scope-pref.js): domicile -> account id by exact normalized name, non-AZNG operator -> vehicle group id
// (/vehiclegroups: account id + name ending '-<OP>'), learning pass for unmatched domiciles / missing units,
// TTL / sig cache, single-flight, singular params only, verification (totalElements < totalUnfiltered) with
// fallback to today's full pull, merge + dedupe + fleet filter, toggle OFF = today's paths, the watcher poll
// on scoped paths only, and no account / group PII in results or logs. Fake Aperia server; no network.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installFakeLogger } from './fixtures/zoom/fake-electron.js';
import { NOW, VEHICLE_DETAIL, PII, PII_STRINGS } from './fixtures/aperia/responses.js';
import { LIVE_ROWS, LIVE_ACCOUNTS, LIVE_COMBOS, unitId } from './fixtures/aperia/live-fleet.js';

const require = createRequire(import.meta.url);
const logger = installFakeLogger(require);
const C = require('../src/aperia/constants');
const client = require('../src/aperia/client');
const AS = require('../src/aperia/account-scope');
const watcher = require('../src/aperia/watcher');
const paths = require('../src/config/paths');

const IGNORED = /[?&](accountIds|accounts|account|accountNames?|vehicleGroupIds|groupIds?|vehicleGroups|vehicleGroupNames?)=/;

// ── fake Aperia server ─────────────────────────────────────────────────────
const V = (id, unit, acc, grp) => ({ id, fleetVehicleId: unit, vin: 'VIN' + id, type: 'TRACTOR', account: acc, group: grp });
const A = { ABE40: { id: 25102, name: 'ABE40' }, AVP40: { id: 25075, name: 'AVP40' }, OTHER: { id: 999, name: 'OTHER' }, EOFE: { id: 555, name: 'EOFE' } };
const G = {
  ABE_TUZR: { id: 653, name: 'ABE-TUZR', acc: A.ABE40 }, ABE_AMZL: { id: 700, name: 'ABE-AMZL', acc: A.ABE40 },
  AVP_YTSC: { id: 800, name: 'AVP-YTSC', acc: A.AVP40 }, OTH_X: { id: 900, name: 'OTH-TUZR', acc: A.OTHER }, EOF_EOFE: { id: 556, name: 'EOF-EOFE', acc: A.EOFE },
};
const grp = (g) => ({ id: g.id, name: g.name });
const VEHICLES = [
  V(1, 'T1', A.ABE40, grp(G.ABE_TUZR)), V(2, 'T2', A.ABE40, grp(G.ABE_TUZR)), V(3, 'Z1', A.ABE40, grp(G.ABE_AMZL)),
  V(4, 'NOTMINE', A.ABE40, grp(G.ABE_TUZR)), V(5, 'A1', A.AVP40, grp(G.AVP_YTSC)), V(6, 'O1', A.OTHER, grp(G.OTH_X)),
  V(7, 'L1', A.EOFE, grp(G.EOF_EOFE)),
];
const ISSUES = { 1: [91, 92], 4: [94], 5: [95], 6: [96], 7: [97] };
const FLEET = [
  { equipmentId: 'T1', domicileSite: 'ABE40', operator: 'TUZR' }, { equipmentId: 'T2', domicileSite: 'ABE40', operator: 'TUZR' },
  { equipmentId: 'Z1', domicileSite: 'ABE40', operator: 'AZNG' }, { equipmentId: 'A1', domicileSite: 'AVP40', operator: 'YTSC' },
  { equipmentId: 'L1', domicileSite: 'EOFE01', operator: 'EOFE' }, { equipmentId: 'GONE1', domicileSite: 'BUF', operator: 'AZNG' },
];
const pii = (o) => Object.assign({}, o, JSON.parse(JSON.stringify(PII)));

function fakeServer(o = {}) {
  const t = {
    calls: [],
    async getJson(p) {
      t.calls.push(p);
      if (o.intercept) { const r = await o.intercept(p); if (r) return r; }
      if (!C.isAllowedApiPath(p)) return { ok: false, code: 'APERIA_PATH_NOT_ALLOWED' };
      const [pathname, qs = ''] = p.split('?');
      const q = new URLSearchParams(qs);
      const accountId = q.get('accountId');
      const groupId = q.get('vehicleGroupId');
      const filtered = o.ignoreFilter ? VEHICLES : VEHICLES.filter((v) => (!accountId || String(v.account.id) === accountId) && (!groupId || String(v.group.id) === groupId));
      const unfiltered = o.noUnfiltered ? {} : { totalUnfilteredElements: VEHICLES.length };
      if (pathname === C.ACCOUNTS_PATH) {
        return { ok: true, status: 200, value: { accounts: Object.values(A).map((a) => pii(Object.assign({ vehiclesCount: VEHICLES.filter((v) => v.account.id === a.id).length, parentAccount: { id: 1, name: 'Sentinelparent' } }, a))), totalPages: 1, totalElements: 4 } };
      }
      if (pathname === C.VEHICLE_GROUPS_PATH) {
        return { ok: true, status: 200, value: { vehicleGroups: Object.values(G).map((g) => pii({ id: g.id, name: g.name, account: pii(g.acc), vehiclesCount: VEHICLES.filter((v) => v.group.id === g.id).length, managers: [pii({})] })), totalPages: 1, totalElements: 5 } };
      }
      if (pathname === C.VEHICLES_PATH) {
        // Per-unit search: only o.unitParam narrows (exact fleetVehicleId); every other unit key is ignored
        // (the full list). o.unitMismatch(unit) -> a wrong vehicle for that unit, filter applied.
        const uk = C.UNIT_SEARCH_PARAMS.find((k) => q.has(k));
        if (uk && uk === o.unitParam) {
          const unit = q.get(uk);
          const hit = o.unitMismatch && o.unitMismatch(unit) ? [VEHICLES[0]] : VEHICLES.filter((v) => v.fleetVehicleId === unit);
          return { ok: true, status: 200, value: Object.assign(hit.length ? { vehicles: hit.map(pii) } : {}, { totalElements: hit.length, totalPages: hit.length ? 1 : 0 }, unfiltered) };
        }
        return { ok: true, status: 200, value: Object.assign({ vehicles: filtered.map(pii), totalElements: filtered.length, totalPages: 1 }, unfiltered) };
      }
      if (pathname === C.ISSUES_BY_VEHICLE_PATH) {
        const content = filtered.filter((v) => ISSUES[v.id]).map((v) => pii({ id: v.id, fleetVehicleId: v.fleetVehicleId, account: v.account, vehicleGroupName: v.group.name,
          issues: ISSUES[v.id].map((id) => ({ id, severity: 'CRITICAL', state: 'UNDERINFLATION', position: 'R1IC', positionName: 'Right Steer', dateDetected: '2026-11-22T10:00:00Z' })) }));
        const all = VEHICLES.filter((v) => ISSUES[v.id]).length;
        return { ok: true, status: 200, value: Object.assign({ content, totalElements: content.length, totalPages: 1 }, o.noUnfiltered ? {} : { totalUnfilteredElements: all }) };
      }
      const m = /^\/api\/v1\/vehicles\/(\w+)$/.exec(pathname);
      if (m) {
        const v = VEHICLES.find((x) => String(x.id) === m[1]);
        return { ok: true, status: 200, value: Object.assign(JSON.parse(JSON.stringify(VEHICLE_DETAIL)), { id: Number(m[1]), fleetVehicleId: v ? v.fleetVehicleId : 'X', account: { name: v ? v.account.name : '' } }) };
      }
      return { ok: false, code: 'APERIA_PATH_NOT_ALLOWED' };
    },
  };
  return t;
}

let now = NOW;
let scopeOn = true;
function setup(o = {}, rows = FLEET) {
  const transport = fakeServer(o);
  const session = { reauth: vi.fn(async () => ({ ok: false, code: 'APERIA_SESSION_EXPIRED' })), notePull: vi.fn() };
  const store = { load: vi.fn(() => ({ rows })) };
  const scopePref = Object.assign({ load: () => ({ enabled: scopeOn }) }, o.unitParams ? { unitParams: () => o.unitParams } : {});
  client._setDeps({ transport, session, dtnaStore: { all: () => [] }, now: () => now, store, scopePref });
  return { transport, store, ctx: {} };
}
const scopedCalls = (t) => t.calls.filter((p) => /[?&](accountId|vehicleGroupId)=/.test(p));
const fullCalls = (t, pathname) => t.calls.filter((p) => p.split('?')[0] === pathname && !/[?&](accountId|vehicleGroupId)=/.test(p));

beforeEach(() => { client._resetForTests(); watcher._resetForTests && watcher._resetForTests(); now = NOW; scopeOn = true; logger.clear(); });

describe('account-scope resolve (build)', () => {
  it('exact normalized name match, learning pass, notInAperia, groups by account id + "-<OP>"; no PII retained', async () => {
    const { transport, ctx } = setup();
    expect((await client.buildIndex(ctx)).ok).toBe(true);
    const st = client.scopeStatus();
    expect(st).toMatchObject({ enabled: true, state: 'scoped', unmatched: ['BUF'], unresolvedGroups: [], notInAperia: 1 });
    expect(st.domiciles.map((d) => [d.domicile, d.accountIds])).toEqual([['ABE40', ['25102']], ['AVP40', ['25075']], ['BUF', []], ['EOFE01', ['555']]]);
    expect(st.domiciles.find((d) => d.domicile === 'ABE40').groups).toEqual([{ name: 'ABE-TUZR', id: '653' }]);
    expect(st.domiciles.find((d) => d.domicile === 'EOFE01').groups).toEqual([{ name: 'EOF-EOFE', id: '556' }]);
    // Build: accounts, one scoped vehicles call per matched account, the per-unit probes (none verifies on
    // this server), then ONE learning full pull, the groups list.
    expect(transport.calls.slice(0, 8)).toEqual([C.accountsPath(0), C.vehiclesPath(0, { accountId: 25102 }), C.vehiclesPath(0, { accountId: 25075 }),
      ...C.UNIT_SEARCH_PARAMS.map((k) => C.vehiclesUnitPath(0, k, 'A1')), C.vehiclesPath(0), C.vehicleGroupsPath(0)]);
    expect(transport.calls.some((p) => IGNORED.test(p))).toBe(false);
    const s = JSON.stringify(st) + logger.text() + JSON.stringify(client.indexRows());
    for (const x of PII_STRINGS.concat(['Sentinelparent', 'parentAccount', 'managers'])) expect(s).not.toContain(x);
  });

  it('unmatched domiciles are logged once per rebuild (codes only)', async () => {
    const { ctx } = setup();
    await client.listIssues(ctx);
    await client.listIssues(ctx);
    const scopeLines = logger.lines.filter((l) => l.args[0] === '[aperia] scope' && l.args[1] && l.args[1].op === 'scope');
    expect(scopeLines).toHaveLength(1);
    expect(scopeLines[0].args[1]).toMatchObject({ unmatched: ['BUF'], notInAperia: 1, accounts: ['25102', '25075', '555'] });
  });

  it('cache: reused within the TTL with the same sig; rebuilt on a sig change and after the TTL; single-flight', async () => {
    const { transport, store, ctx } = setup();
    await Promise.all([client.listIssues(ctx), client.listIssues(ctx)]);
    const n = () => transport.calls.filter((p) => p.startsWith(C.ACCOUNTS_PATH)).length;
    expect(n()).toBe(1);
    now = NOW + 3600e3;
    await client.listIssues(ctx);
    expect(n()).toBe(1);
    store.load.mockImplementation(() => ({ rows: FLEET.concat([{ equipmentId: 'T3', domicileSite: 'ABE40', operator: 'SAPB' }]) }));
    await client.listIssues(ctx);
    expect(n()).toBe(2);
    now = NOW + 3600e3 + C.INDEX_TTL_MS + 1;
    await client.listIssues(ctx);
    expect(n()).toBe(3);
  });

  it('a group list failure leaves the groups unresolved (logged) and keeps the domicile search', async () => {
    const { transport, ctx } = setup({ intercept: (p) => (p.startsWith(C.VEHICLE_GROUPS_PATH) ? { ok: false, code: 'APERIA_HTTP', status: 500 } : null) });
    const r = await client.listIssues(ctx);
    expect(r.ok).toBe(true);
    expect(client.scopeStatus()).toMatchObject({ state: 'scoped', unresolvedGroups: ['ABE-TUZR', 'AVP-YTSC', 'EOF-EOFE'] });
    expect(scopedCalls(transport).filter((p) => p.includes('vehicleGroupId='))).toEqual([]);
    expect(r.rows.map((x) => x.issueId).sort()).toEqual(['91', '92', '95', '97']);
  });
});

describe('client: scoped reads (toggle ON)', () => {
  it('listIssues: one accountId= call per account + one vehicleGroupId= call per non-AZNG group; merged, deduped, fleet units only', async () => {
    const { transport, ctx } = setup();
    const r = await client.listIssues(ctx);
    expect(r.ok).toBe(true);
    const issueCalls = transport.calls.filter((p) => p.startsWith(C.ISSUES_BY_VEHICLE_PATH));
    expect(issueCalls).toEqual([
      C.issuesByVehiclePath(0, { accountId: 25102 }), C.issuesByVehiclePath(0, { accountId: 25075 }), C.issuesByVehiclePath(0, { accountId: 555 }),
      C.issuesByVehiclePath(0, { vehicleGroupId: 653 }), C.issuesByVehiclePath(0, { vehicleGroupId: 800 }), C.issuesByVehiclePath(0, { vehicleGroupId: 556 }),
    ]);
    // Vehicle 1 comes back from both account 25102 and group 653 -> once. NOTMINE (same account) and O1 dropped.
    expect(r.rows.map((x) => x.issueId).sort()).toEqual(['91', '92', '95', '97']);
    expect(new Set(r.rows.map((x) => x.issueId)).size).toBe(r.rows.length);
    expect(r.vehicles).toBe(3);
    expect(transport.calls.some((p) => IGNORED.test(p))).toBe(false);
    expect(JSON.stringify(r)).not.toContain('sentinel');
  });

  it('buildIndex / fleetTires: the fleet units of the scoped account + group reads only', async () => {
    const { transport, ctx } = setup();
    const r = await client.fleetTires({ ctx });
    // Fleet units in Aperia: T1, T2, Z1 (AZNG, via the ABE40 account), A1, L1 (learned account). NOTMINE / O1 dropped.
    expect(r).toMatchObject({ ok: true, total: 5, failed: 0 });
    expect(client.indexRows().map((x) => x.fleetVehicleId).sort()).toEqual(['A1', 'L1', 'T1', 'T2', 'Z1']);
    expect(transport.calls.filter((p) => /^\/api\/v1\/vehicles\/\w+$/.test(p))).toHaveLength(5);
  });

  it('lookupUnit: a miss on the scoped index does one unscoped full build at once', async () => {
    const { transport, ctx } = setup();
    expect((await client.lookupUnit('T1', ctx)).ok).toBe(true);
    const before = fullCalls(transport, C.VEHICLES_PATH).length;
    const r = await client.lookupUnit('O1', ctx);
    expect(r.ok).toBe(true);
    expect(r.unit.fleetVehicleId).toBe('O1');
    expect(fullCalls(transport, C.VEHICLES_PATH).length).toBe(before + 1);
    expect((await client.lookupUnit('NOPE', ctx)).code).toBe('APERIA_UNIT_NOT_FOUND');
    expect(fullCalls(transport, C.VEHICLES_PATH).length).toBe(before + 1);
  });

  it('unverified (server ignored the filter: totalElements === totalUnfiltered) -> full pull, scope marked unverified, next call makes no scoped call', async () => {
    const { transport, ctx } = setup({ ignoreFilter: true });
    const r = await client.listIssues(ctx);
    expect(r.ok).toBe(true);
    expect(r.rows.map((x) => x.issueId).sort()).toEqual(['91', '92', '94', '95', '96', '97']); // today's full feed
    expect(client.scopeStatus().state).toBe('unverified');
    expect(logger.text()).toContain('APERIA_SCOPE_UNVERIFIED');
    const n = transport.calls.length;
    await client.listIssues(ctx);
    expect(transport.calls.slice(n)).toEqual([C.issuesByVehiclePath(0)]);
  });

  it('an unverified issues response (after a verified build) discards every scoped row and falls back', async () => {
    let bad = false;
    const { transport, ctx } = setup({ intercept: (p) => (bad && p.includes('vehicleGroupId=800')
      ? { ok: true, status: 200, value: { content: [], totalElements: 4, totalUnfilteredElements: 4, totalPages: 1 } } : null) });
    await client.buildIndex(ctx);
    bad = true;
    const r = await client.listIssues(ctx);
    expect(r.rows).toHaveLength(6);
    expect(transport.calls[transport.calls.length - 1]).toBe(C.issuesByVehiclePath(0));
    expect(client.scopeStatus().state).toBe('unverified');
  });

  it('no unfiltered total: vehicles verify by the account vehiclesCount; issues cannot verify -> fallback', async () => {
    const { ctx } = setup({ noUnfiltered: true });
    expect((await client.buildIndex(ctx)).ok).toBe(true);
    expect(client.scopeStatus().state).toBe('scoped');
    const r = await client.listIssues(ctx);
    expect(r.rows).toHaveLength(6);
    expect(client.scopeStatus().state).toBe('unverified');
  });

  it('a non-fatal scoped error falls back; a fatal code propagates unchanged', async () => {
    let code = 'APERIA_HTTP';
    const { ctx } = setup({ intercept: (p) => (p.includes('accountId=25075') && p.startsWith(C.ISSUES_BY_VEHICLE_PATH) ? { ok: false, code } : null) });
    await client.buildIndex(ctx);
    expect((await client.listIssues(ctx)).rows).toHaveLength(6);
    client._resetForTests();
    code = 'APERIA_SIGNIN_REQUIRED';
    const s2 = setup({ intercept: (p) => (p.includes('accountId=25075') && p.startsWith(C.ISSUES_BY_VEHICLE_PATH) ? { ok: false, code } : null) });
    expect(await client.listIssues(s2.ctx)).toEqual({ ok: false, code: 'APERIA_SIGNIN_REQUIRED' });
  });

  it('an /accounts failure or a fleet without domiciles -> today\'s full pull', async () => {
    const { transport, ctx } = setup({ intercept: (p) => (p.startsWith(C.ACCOUNTS_PATH) ? { ok: false, code: 'APERIA_HTTP' } : null) });
    expect((await client.listIssues(ctx)).rows).toHaveLength(6);
    expect(scopedCalls(transport)).toEqual([]);
    client._resetForTests();
    const s2 = setup({}, [{ equipmentId: 'T1' }]);
    await client.listIssues(s2.ctx);
    expect(s2.transport.calls).toEqual([C.issuesByVehiclePath(0)]);
  });
});

describe('toggle OFF and the scope pref', () => {
  it('toggle OFF: exactly today\'s unscoped paths (no /accounts, no /vehiclegroups, no scope param)', async () => {
    scopeOn = false;
    const { transport, ctx } = setup();
    await client.listIssues(ctx);
    await client.buildIndex(ctx);
    expect(transport.calls).toEqual([C.issuesByVehiclePath(0), C.vehiclesPath(0)]);
    expect(client.scopeStatus()).toMatchObject({ enabled: false, state: 'off' });
  });

  it('invalidateScope drops the scope and the index', async () => {
    const { transport, ctx } = setup();
    await client.buildIndex(ctx);
    client.invalidateScope();
    expect(client.scopeStatus().state).toBe('pending');
    expect(client.indexRows()).toEqual([]);
    const n = transport.calls.filter((p) => p.startsWith(C.ACCOUNTS_PATH)).length;
    await client.buildIndex(ctx);
    expect(transport.calls.filter((p) => p.startsWith(C.ACCOUNTS_PATH)).length).toBe(n + 1);
  });

  it('scope-pref: missing or corrupt -> enabled:true; save round-trips atomically', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aperia-scope-pref-'));
    paths.setDataDir(tmp);
    try {
      const pref = require('../src/aperia/scope-pref');
      expect(pref.load()).toEqual({ enabled: true });
      fs.writeFileSync(pref.filePath(), '{nope');
      expect(pref.load()).toEqual({ enabled: true });
      expect(pref.save(false)).toBe(true);
      expect(pref.load()).toEqual({ enabled: false });
      expect(path.basename(pref.filePath())).toBe('aperia_scope_pref.json');
      expect(fs.existsSync(pref.filePath() + '.tmp')).toBe(false);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('the alert watcher poll is scoped too', () => {
  it('pollNow calls only scoped issue paths when scoping is on, and notifies fleet units only', async () => {
    const { transport, ctx } = setup();
    ctx.lastData = { rows: FLEET };
    const sent = [];
    watcher._setDeps({ client, capture: { current: () => 'tok', wsToken: () => null }, seenStore: { loadAll: () => ({ ids: new Map(), sev: new Map() }), save: () => {} },
      Notification: null, send: (ch, p) => sent.push(p), now: () => now, share: null });
    expect((await watcher.start({ ctx })).ok).toBe(true);
    ISSUES[2] = [93];
    ISSUES[4] = [94, 98];
    const n = transport.calls.length;
    try {
      const r = await watcher.pollNow(ctx);
      expect(r).toMatchObject({ ok: true, newCount: 1 });
      const poll = transport.calls.slice(n);
      expect(poll.length).toBeGreaterThan(0);
      expect(poll.every((p) => p.startsWith(C.ISSUES_BY_VEHICLE_PATH) && /[?&](accountId|vehicleGroupId)=\d+$/.test(p))).toBe(true);
      expect(sent.filter((x) => x.type === 'alert').map((x) => x.alert.fleetVehicleId)).toEqual(['T2']);
    } finally {
      delete ISSUES[2];
      ISSUES[4] = [94];
      watcher.stop();
      watcher._setDeps({});
    }
  });
});

describe('live combos fixture', () => {
  it('every domicile gets an account query, every non-AZNG operator a group query, AZNG none; BUF falls back', async () => {
    // A fake server built from the live combos and account ids; group ids are synthetic (account id * 10 + n).
    const accts = Object.entries(LIVE_ACCOUNTS).map(([name, [id]]) => ({ id, name }));
    const groups = [];
    for (const [dom, op] of LIVE_COMBOS) {
      if (op === 'AZNG' || !LIVE_ACCOUNTS[dom]) continue;
      const id = LIVE_ACCOUNTS[dom][0] * 10 + groups.filter((g) => g.dom === dom).length;
      groups.push({ dom, op, id, name: dom.slice(0, 3) + '-' + op, account: { id: LIVE_ACCOUNTS[dom][0], name: dom } });
    }
    const vehicles = [];
    let vid = 1;
    for (const [dom, op, n] of LIVE_COMBOS) {
      if (!LIVE_ACCOUNTS[dom]) continue; // BUF: not in Aperia
      const g = groups.find((x) => x.dom === dom && x.op === op);
      for (let i = 0; i < n; i++) vehicles.push({ id: vid++, fleetVehicleId: unitId(dom, op, i), account: { id: LIVE_ACCOUNTS[dom][0], name: dom }, group: g ? { id: g.id, name: g.name } : { id: 1, name: 'AMZL' } });
    }
    vehicles.push({ id: 99999, fleetVehicleId: 'OUTSIDER', account: { id: 25102, name: 'ABE40' }, group: { id: 251020, name: 'ABE-AGNLI' } });
    const calls = [];
    const transport = { async getJson(p) {
      calls.push(p);
      expect(C.isAllowedApiPath(p)).toBe(true);
      const [pn, qs = ''] = p.split('?');
      const q = new URLSearchParams(qs);
      if (pn === C.ACCOUNTS_PATH) return { ok: true, value: { accounts: accts.map((a) => pii(Object.assign({ vehiclesCount: vehicles.filter((v) => v.account.id === a.id).length }, a))), totalPages: 1 } };
      if (pn === C.VEHICLE_GROUPS_PATH) return { ok: true, value: { vehicleGroups: groups.map((g) => pii({ id: g.id, name: g.name, account: g.account })), totalPages: 1 } };
      const f = vehicles.filter((v) => (!q.get('accountId') || String(v.account.id) === q.get('accountId')) && (!q.get('vehicleGroupId') || String(v.group.id) === q.get('vehicleGroupId')));
      if (pn === C.VEHICLES_PATH) return { ok: true, value: { vehicles: f, totalElements: f.length, totalUnfilteredElements: vehicles.length, totalPages: 1 } };
      if (pn === C.ISSUES_BY_VEHICLE_PATH) {
        const content = f.map((v) => ({ id: v.id, fleetVehicleId: v.fleetVehicleId, account: v.account, issues: [{ id: 'i' + v.id, severity: 'MAJOR' }] }));
        return { ok: true, value: { content, totalElements: content.length, totalUnfilteredElements: vehicles.length, totalPages: 1 } };
      }
      return { ok: false, code: 'APERIA_PATH_NOT_ALLOWED' };
    } };
    client._setDeps({ transport, session: { reauth: async () => ({ ok: false }), notePull() {} }, now: () => now, store: { load: () => ({ rows: LIVE_ROWS }) }, scopePref: { load: () => ({ enabled: true }) } });
    const r = await client.listIssues({});
    expect(r.ok).toBe(true);
    const issueCalls = calls.filter((p) => p.startsWith(C.ISSUES_BY_VEHICLE_PATH));
    const acctQ = issueCalls.filter((p) => p.includes('accountId=')).map((p) => /accountId=(\d+)/.exec(p)[1]);
    const grpQ = issueCalls.filter((p) => p.includes('vehicleGroupId=')).map((p) => /vehicleGroupId=(\d+)/.exec(p)[1]);
    expect(acctQ.sort()).toEqual(Object.values(LIVE_ACCOUNTS).map(([id]) => String(id)).sort());
    expect(grpQ.sort()).toEqual(groups.map((g) => String(g.id)).sort());
    expect(grpQ).toHaveLength(LIVE_COMBOS.filter(([d, op]) => op !== 'AZNG' && d !== 'BUF').length);
    expect(calls.some((p) => IGNORED.test(p))).toBe(false);
    // Merged result == the fleet-filtered set (every Aperia fleet unit once, OUTSIDER dropped, BUF absent).
    const expected = LIVE_ROWS.filter((x) => x.domicileSite !== 'BUF').map((x) => x.equipmentId.toUpperCase()).sort();
    expect(r.rows.map((x) => x.fleetVehicleId.toUpperCase()).sort()).toEqual(expected);
    expect(client.scopeStatus()).toMatchObject({ state: 'scoped', unmatched: ['BUF'], notInAperia: 3, unresolvedGroups: [] });
  });
});

// ── per-unit fallback: scoped -> per-unit search -> full learning pull ─────
const UNIT_RE = new RegExp('[?&](' + C.UNIT_SEARCH_PARAMS.join('|') + ')=');
const unitCalls = (t) => t.calls.filter((p) => UNIT_RE.test(p));
const fullPulls = (t) => t.calls.filter((p) => p.split('?')[0] === C.VEHICLES_PATH && !/[?&](accountId|vehicleGroupId)=/.test(p) && !UNIT_RE.test(p));
const unitLines = () => logger.lines.filter((l) => l.args[0] === '[aperia] scope unit').map((l) => l.args[1]);

describe('per-unit fallback for units the scoped searches miss', () => {
  it('chain order: scoped account pulls, then per-unit probes + searches, no full pull once a param verifies', async () => {
    const { transport, ctx } = setup({ unitParam: 'search' });
    expect((await client.buildIndex(ctx)).ok).toBe(true);
    const u = (k, unit) => C.vehiclesUnitPath(0, k, unit);
    expect(transport.calls).toEqual([
      C.accountsPath(0), C.vehiclesPath(0, { accountId: 25102 }), C.vehiclesPath(0, { accountId: 25075 }),
      // probes on a known fleet unit (A1): fleetVehicleId / fleetVehicleIds are ignored here, search verifies
      u('fleetVehicleId', 'A1'), u('fleetVehicleIds', 'A1'), u('search', 'A1'),
      // the uncovered units: L1 (account EOFE, name != EOFE01) and GONE1 (BUF, not in Aperia)
      u('search', 'L1'), u('search', 'GONE1'),
      C.vehicleGroupsPath(0),
      C.vehiclesPath(0, { accountId: 25102 }), C.vehiclesPath(0, { accountId: 25075 }), C.vehiclesPath(0, { accountId: 555 }),
      C.vehiclesPath(0, { vehicleGroupId: 653 }), C.vehiclesPath(0, { vehicleGroupId: 800 }), C.vehiclesPath(0, { vehicleGroupId: 556 }),
    ]);
    expect(fullPulls(transport)).toEqual([]);
    expect(transport.calls.every((p) => C.isAllowedApiPath(p))).toBe(true);
    // L1 found by the per-unit search -> its account (555) is learned, as the full pull used to do.
    expect(client.indexRows().map((x) => x.fleetVehicleId).sort()).toEqual(['A1', 'L1', 'T1', 'T2', 'Z1']);
    expect(client.scopeStatus()).toMatchObject({ state: 'scoped', unmatched: ['BUF'], notInAperia: 1 });
    expect(unitLines()).toEqual([expect.objectContaining({ op: 'unitSearch', perUnitParam: 'search', searched: 2, found: 1, notInAperia: 1, fallbackFull: false, probes: 3 })]);
    expect(logger.text()).not.toContain('GONE1');
  });

  it('an ignored per-unit param (unfiltered result) is rejected; none verifies -> one full learning pull', async () => {
    const { transport, ctx } = setup();
    expect((await client.buildIndex(ctx)).ok).toBe(true);
    expect(unitCalls(transport)).toEqual(C.UNIT_SEARCH_PARAMS.map((k) => C.vehiclesUnitPath(0, k, 'A1')));
    expect(fullPulls(transport)).toEqual([C.vehiclesPath(0)]);
    expect(unitLines()).toEqual([expect.objectContaining({ perUnitParam: null, searched: 0, fallbackFull: true, code: 'APERIA_UNIT_SEARCH_UNVERIFIED' })]);
    expect(client.scopeStatus()).toMatchObject({ state: 'scoped', notInAperia: 1 });
  });

  it('per-unit searches read page 0 only: an ignored param reporting many pages is never paged through', async () => {
    // Ignored params return the full fleet split over 18 pages; one "narrowing" param reports 3 matches on
    // 2 pages (more than page 0 holds) -> also unverified. Only page 0 is requested per probe.
    const intercept = (p) => {
      if (!UNIT_RE.test(p)) return null;
      const q = new URLSearchParams(p.split('?')[1]);
      if (q.has('search')) return { ok: true, value: { vehicles: [pii(VEHICLES[4])], totalElements: 3, totalUnfilteredElements: 9000, totalPages: 2 } };
      return { ok: true, value: { vehicles: VEHICLES.slice(0, 2).map(pii), totalElements: 9000, totalUnfilteredElements: 9000, totalPages: 18 } };
    };
    const { transport, ctx } = setup({ intercept });
    expect((await client.buildIndex(ctx)).ok).toBe(true);
    expect(unitCalls(transport)).toEqual(C.UNIT_SEARCH_PARAMS.map((k) => C.vehiclesUnitPath(0, k, 'A1')));
    expect(unitCalls(transport).every((p) => /[?&]page=0&/.test(p) && p.includes('&size=' + C.UNIT_PAGE_SIZE + '&'))).toBe(true);
    expect(fullPulls(transport)).toEqual([C.vehiclesPath(0)]);
    expect(unitLines()).toEqual([expect.objectContaining({ perUnitParam: null, fallbackFull: true, probes: C.UNIT_SEARCH_PARAMS.length })]);
  });
  it('a fleetVehicleId mismatch is rejected: on the probe (next candidate tried) and on a unit search (full pull, param dropped)', async () => {
    const s1 = setup({ unitParam: 'fleetVehicleId', unitMismatch: () => true });
    await client.buildIndex(s1.ctx);
    expect(unitCalls(s1.transport)).toHaveLength(C.UNIT_SEARCH_PARAMS.length);
    expect(fullPulls(s1.transport)).toHaveLength(1);
    client._resetForTests(); logger.clear();
    const s2 = setup({ unitParam: 'fleetVehicleId', unitMismatch: (unit) => unit === 'L1' });
    await client.buildIndex(s2.ctx);
    expect(fullPulls(s2.transport)).toHaveLength(1);
    expect(unitLines()).toEqual([expect.objectContaining({ perUnitParam: 'fleetVehicleId', fallbackFull: true, code: 'APERIA_UNIT_SEARCH_UNVERIFIED' })]);
    expect(client.indexRows().map((x) => x.fleetVehicleId).sort()).toEqual(['A1', 'L1', 'T1', 'T2', 'Z1']);
    // The param was dropped: the next rebuild probes again.
    now = NOW + C.INDEX_TTL_MS - 1;
    s2.store.load.mockImplementation(() => ({ rows: FLEET.concat([{ equipmentId: 'T9', domicileSite: 'ZZZ1', operator: 'AZNG' }]) }));
    const n = s2.transport.calls.length;
    await client.buildIndex(s2.ctx, { force: true });
    expect(s2.transport.calls.slice(n).filter((p) => UNIT_RE.test(p))[0]).toBe(C.vehiclesUnitPath(0, 'fleetVehicleId', 'A1'));
  });

  it('notInAperia and found units are cached with the param: not searched again until the TTL', async () => {
    const { transport, store, ctx } = setup({ unitParam: 'fleetVehicleId' });
    await client.buildIndex(ctx);
    expect(unitCalls(transport)).toEqual(['A1', 'L1', 'GONE1'].map((x) => C.vehiclesUnitPath(0, 'fleetVehicleId', x)));
    // A sig change rebuilds the scope: only the new uncovered unit is searched, no probe, no full pull.
    store.load.mockImplementation(() => ({ rows: FLEET.concat([{ equipmentId: 'NEW1', domicileSite: 'BUF', operator: 'TUZR' }]) }));
    now = NOW + 3600e3;
    let n = transport.calls.length;
    await client.buildIndex(ctx, { force: true });
    expect(unitCalls({ calls: transport.calls.slice(n) })).toEqual([C.vehiclesUnitPath(0, 'fleetVehicleId', 'NEW1')]);
    expect(client.scopeStatus().notInAperia).toBe(2);
    // A rebuild with nothing new to search makes no per-unit call at all.
    store.load.mockImplementation(() => ({ rows: FLEET }));
    n = transport.calls.length;
    await client.buildIndex(ctx, { force: true });
    expect(unitCalls({ calls: transport.calls.slice(n) })).toEqual([]);
    expect(client.indexRows().map((x) => x.fleetVehicleId)).toContain('L1');
    // After the TTL (of the last scope build too): probe again and search every uncovered unit again.
    now = NOW + 3600e3 + C.INDEX_TTL_MS;
    n = transport.calls.length;
    await client.buildIndex(ctx, { force: true });
    expect(unitCalls({ calls: transport.calls.slice(n) })).toEqual(['A1', 'L1', 'GONE1'].map((x) => C.vehiclesUnitPath(0, 'fleetVehicleId', x)));
    expect(fullPulls(transport)).toEqual([]);
  });

  it('full pull only when per-unit is unusable: a per-unit error, or unitParams [] (no candidates); fatal codes propagate', async () => {
    const s1 = setup({ unitParam: 'fleetVehicleId', intercept: (p) => (p.includes('fleetVehicleId=GONE1') ? { ok: false, code: 'APERIA_HTTP' } : null) });
    await client.buildIndex(s1.ctx);
    expect(fullPulls(s1.transport)).toHaveLength(1);
    expect(unitLines()[0]).toMatchObject({ fallbackFull: true, code: 'APERIA_HTTP' });
    client._resetForTests(); logger.clear();
    const s2 = setup({ unitParam: 'fleetVehicleId', unitParams: [] });
    await client.buildIndex(s2.ctx);
    expect(unitCalls(s2.transport)).toEqual([]);
    expect(fullPulls(s2.transport)).toHaveLength(1);
    client._resetForTests();
    const s3 = setup({ unitParam: 'fleetVehicleId', unitParams: ['search', 'fleetVehicleId'] });
    await client.buildIndex(s3.ctx);
    expect(unitCalls(s3.transport).slice(0, 2)).toEqual([C.vehiclesUnitPath(0, 'search', 'A1'), C.vehiclesUnitPath(0, 'fleetVehicleId', 'A1')]);
    expect(fullPulls(s3.transport)).toEqual([]);
    client._resetForTests();
    const s4 = setup({ unitParam: 'fleetVehicleId', intercept: (p) => (p.includes('fleetVehicleId=L1') ? { ok: false, code: 'APERIA_CANCELLED' } : null) });
    expect(await client.buildIndex(s4.ctx)).toEqual({ ok: false, code: 'APERIA_CANCELLED' });
    expect(fullPulls(s4.transport)).toEqual([]);
  });

  it('toggle OFF: no per-unit search (today\'s unscoped paths)', async () => {
    scopeOn = false;
    const { transport, ctx } = setup({ unitParam: 'fleetVehicleId' });
    await client.listIssues(ctx);
    await client.buildIndex(ctx);
    expect(transport.calls).toEqual([C.issuesByVehiclePath(0), C.vehiclesPath(0)]);
  });

  it('BUF-shaped live fleet: once a per-unit param verifies, no full /vehicles pull ever happens', async () => {
    const vehicles = [];
    let vid = 1;
    for (const [dom, op, n] of LIVE_COMBOS) {
      if (!LIVE_ACCOUNTS[dom]) continue; // BUF: no account; its 3 units are not in Aperia
      for (let i = 0; i < n; i++) vehicles.push({ id: vid++, fleetVehicleId: unitId(dom, op, i), account: { id: LIVE_ACCOUNTS[dom][0], name: dom }, group: { id: 1, name: 'AMZL' } });
    }
    const calls = [];
    const transport = { async getJson(p) {
      calls.push(p);
      expect(C.isAllowedApiPath(p)).toBe(true);
      const [pn, qs = ''] = p.split('?');
      const q = new URLSearchParams(qs);
      if (pn === C.ACCOUNTS_PATH) return { ok: true, value: { accounts: Object.entries(LIVE_ACCOUNTS).map(([name, [id]]) => ({ id, name, vehiclesCount: vehicles.filter((v) => v.account.id === id).length })), totalPages: 1 } };
      if (pn === C.VEHICLE_GROUPS_PATH) return { ok: true, value: { vehicleGroups: [], totalPages: 1 } };
      let f = vehicles.filter((v) => (!q.get('accountId') || String(v.account.id) === q.get('accountId')));
      if (q.has('fleetVehicleId')) f = vehicles.filter((v) => v.fleetVehicleId === q.get('fleetVehicleId'));
      if (pn === C.VEHICLES_PATH) return { ok: true, value: { vehicles: f, totalElements: f.length, totalUnfilteredElements: vehicles.length, totalPages: 1 } };
      if (pn === C.ISSUES_BY_VEHICLE_PATH) {
        const content = f.map((v) => ({ id: v.id, fleetVehicleId: v.fleetVehicleId, account: v.account, issues: [{ id: 'i' + v.id, severity: 'MAJOR' }] }));
        return { ok: true, value: { content, totalElements: content.length, totalUnfilteredElements: vehicles.length, totalPages: 1 } };
      }
      return { ok: false, code: 'APERIA_PATH_NOT_ALLOWED' };
    } };
    client._setDeps({ transport, session: { reauth: async () => ({ ok: false }), notePull() {} }, now: () => now, store: { load: () => ({ rows: LIVE_ROWS }) }, scopePref: { load: () => ({ enabled: true }) } });
    expect((await client.listIssues({})).ok).toBe(true);
    expect((await client.buildIndex({})).ok).toBe(true);
    now = NOW + C.INDEX_TTL_MS + 1;
    expect((await client.buildIndex({}, { force: true })).ok).toBe(true);
    expect(fullPulls({ calls })).toEqual([]);
    expect(calls.some((p) => p.startsWith(C.VEHICLES_PATH + '?') && !/[?&](accountId|vehicleGroupId|fleetVehicleId)=/.test(p))).toBe(false);
    const buf = LIVE_ROWS.filter((x) => x.domicileSite === 'BUF').map((x) => C.vehiclesUnitPath(0, 'fleetVehicleId', x.equipmentId.toUpperCase()));
    expect(unitCalls({ calls }).filter((p) => buf.includes(p))).toHaveLength(buf.length * 2); // once per TTL
    expect(client.scopeStatus()).toMatchObject({ state: 'scoped', unmatched: ['BUF'], notInAperia: 3 });
  });
});

describe('per-unit search paths and the unitParams pref', () => {
  it('vehiclesUnitPath + isAllowedApiPath: one unit key on /vehicles only, plain value, never with a scope param', () => {
    expect(C.vehiclesUnitPath(0, 'fleetVehicleId', '322599')).toBe('/api/v1/vehicles?page=0&size=10&fleetVehicleId=322599');
    for (const k of C.UNIT_SEARCH_PARAMS) expect(C.isAllowedApiPath(C.vehiclesUnitPath(0, k, 'B12195'))).toBe(true);
    expect(C.vehiclesUnitPath(0, 'vin', '322599')).toBe(null);
    expect(C.vehiclesUnitPath(0, 'search', 'a b')).toBe(null);
    expect(C.vehiclesUnitPath(0, 'search', '')).toBe(null);
    const v = C.vehiclesPath(0);
    for (const p of [v + '&fleetVehicleId=1&fleetVehicleIds=1', v + '&search=1&search=2', v + '&fleetVehicleId=1&accountId=2', v + '&vehicleGroupId=2&search=1',
      v + '&fleetVehicleId=', v + '&fleetVehicleId=a%20b&x=1', C.issuesByVehiclePath(0) + '&fleetVehicleId=1', C.accountsPath(0) + '&search=1', '/api/v1/vehicles/104?search=1']) {
      expect(C.isAllowedApiPath(p)).toBe(false);
    }
  });

  it('scope-pref.unitParams: default order, a hand-edited order (unknown names dropped), [] = off; save keeps it', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aperia-scope-pref-'));
    paths.setDataDir(tmp);
    try {
      const pref = require('../src/aperia/scope-pref');
      expect(pref.unitParams()).toEqual(C.UNIT_SEARCH_PARAMS.slice());
      fs.writeFileSync(pref.filePath(), JSON.stringify({ version: 1, enabled: true, unitParams: ['search', 'vin', 'search', 'fleetVehicleId'] }));
      expect(pref.unitParams()).toEqual(['search', 'fleetVehicleId']);
      expect(pref.save(false)).toBe(true);
      expect(pref.load()).toEqual({ enabled: false });
      expect(pref.unitParams()).toEqual(['search', 'fleetVehicleId']);
      fs.writeFileSync(pref.filePath(), JSON.stringify({ version: 1, enabled: true, unitParams: [] }));
      expect(pref.unitParams()).toEqual([]);
      fs.writeFileSync(pref.filePath(), JSON.stringify({ version: 1, enabled: true, unitParams: 'search' }));
      expect(pref.unitParams()).toEqual(C.UNIT_SEARCH_PARAMS.slice());
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

afterEach(() => { client._resetForTests(); });
