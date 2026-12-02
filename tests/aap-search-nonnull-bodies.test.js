// tests/aap-search-nonnull-bodies.test.js
// F1 (data-validation audit): AAP's /serviceaggregates/search rejects
// category:null, fleetIds:null and a missing fleetIds with HTTP 400
// ("non-nullable type", livecheck v2). The widened/PLANNED per-unit searches in
// findOpenWO, refreshUnit and getWorkOrderDetailViaApi used to send those nulls,
// so a unit whose only open WR is PLANNED (B62020 / AMZ503985 shape) silently
// got no WR. The fake page below answers exactly like AAP: 400 on a null or
// missing category/fleetIds, otherwise routes by category.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { mkAsset, mkWo } from './fixtures/fleet-build/aap-fleet-fixture.js';

const require = createRequire(import.meta.url);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aap-nonnull-bodies-'));
require('../src/config/paths').setDataDir(tmpDir);
const aap = require('../src/scrapers/aap_api');
const { mkRoutedPage, mkProvider } = require('./helpers/fake-aap-page.cjs');

const ok = (json) => ({ ok: true, status: 200, json });
const bad = (field) => ({ ok: false, status: 400, json: { message: field + ' is a non-nullable type' } });
const isWoSearch = (r) => r.method === 'POST' && r.path === '/api/v1/serviceaggregates/search';
const isUnitSearch = (r) => isWoSearch(r) && Array.isArray(r.body.equipmentIds) && r.body.equipmentIds.length > 0;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// byUnit: { [unit]: { unplanned: [...], planned: [...] } }
function mkRouter(byUnit) {
  return (r) => {
    if (isWoSearch(r)) {
      if (r.body.category == null) return bad('category');
      if (!has(r.body, 'fleetIds') || r.body.fleetIds === null) return bad('fleetIds');
      const u = isUnitSearch(r) ? (byUnit[r.body.equipmentIds[0]] || { unplanned: [], planned: [] }) : null;
      if (!u) return ok({ serviceAggregates: [] });   // bulk passes: nothing
      return ok({ serviceAggregates: r.body.category === 'PLANNED' ? u.planned : u.unplanned });
    }
    if (r.method === 'POST' && r.path === '/api/v2/assets/search') {
      const key = r.body.fieldFilters && r.body.fieldFilters[0] && r.body.fieldFilters[0].key;
      return ok({ assets: key === 'domicileSite' && r.body.from === 0 ? [mkAsset({ aaid: 'aaid-b6', unit: 'B62020' })] : [] });
    }
    if (r.method === 'GET' && /\/history$/.test(r.path)) return ok({ serviceChangeLogs: [] });
    const a = /^\/api\/v1\/assets\/([^/?]+)$/.exec(r.path);
    if (r.method === 'GET' && a) return ok({ asset: { aaid: a[1], lifecycleState: 'UNAVAILABLE', attributesText: {} } });
    const m = /^\/api\/v1\/serviceaggregates\/([^/?]+)$/.exec(r.path);
    if (r.method === 'GET' && m) return ok({ id: m[1], workRequest: { comments: [] } });
    return ok({});
  };
}
function useRouter(byUnit) {
  const page = mkRoutedPage(mkRouter(byUnit));
  aap._setProviderForTest(mkProvider(() => page));
  return page;
}
const searchBodies = (page) => page.requests.filter(isWoSearch).map((r) => r.body);
const expectNoNullBodies = (page) => {
  const bodies = searchBodies(page);
  expect(bodies.length).toBeGreaterThan(0);
  for (const b of bodies) {
    expect(b.category).not.toBe(null);
    expect(b.category).toBeDefined();
    expect(has(b, 'fleetIds')).toBe(true);
    expect(b.fleetIds).not.toBe(null);
  }
};

// B62020 shape: the unplanned pass sees only closed history, the open WR is a
// PLANNED SCHEDULED one (outside the default UNPLANNED category).
const B62020 = {
  B62020: {
    unplanned: [
      mkWo({ id: 'svc-b6-old', aaid: 'aaid-b6', unit: 'B62020', status: 'COMPLETED', completed: 1700000000000 }),
      mkWo({ id: 'svc-b6-cx', aaid: 'aaid-b6', unit: 'B62020', status: 'CANCELLED' }),
    ],
    planned: [mkWo({ id: 'svc-b6-open', aaid: 'aaid-b6', unit: 'B62020', category: 'PLANNED', status: 'SCHEDULED' })],
  },
};
const ONLY_PLANNED = {
  P1: { unplanned: [], planned: [mkWo({ id: 'svc-p1', aaid: 'aaid-p1', unit: 'P1', category: 'PLANNED', status: 'SCHEDULED' })] },
};

beforeEach(() => {
  aap._setAuthReporterForTest({ isEnabled: () => false, report() {} });
  aap._resetHistoryCacheForTest();
});
afterEach(() => {
  aap.dispose();
  aap._setProviderForTest(null);
});

describe('F1: widened/PLANNED search bodies never send null non-nullable fields', () => {
  it('findOpenWO: no null/missing category or fleetIds; the only-PLANNED open WO is found', async () => {
    const page = useRouter(ONLY_PLANNED);
    const wo = await aap.findOpenWO('P1');
    expect(wo && wo.id).toBe('svc-p1');
    expectNoNullBodies(page);
  });
  it('refreshUnit: no null/missing category or fleetIds; the only-PLANNED open WO is the primary', async () => {
    const page = useRouter(ONLY_PLANNED);
    const row = await aap.refreshUnit('P1');
    expect(row.workRequestId).toBe('svc-p1');
    expect(row._plannedPassOk).toBe(true);
    expectNoNullBodies(page);
  });
  it('getWorkOrderDetailViaApi: no null/missing category or fleetIds; resolves the only-PLANNED WO', async () => {
    const page = useRouter(ONLY_PLANNED);
    const d = await aap.getWorkOrderDetailViaApi('P1');
    expect(d.error).toBeUndefined();
    expect(d.noWO).toBeUndefined();
    expect(JSON.stringify(d)).toContain('svc-p1');
    expectNoNullBodies(page);
  });
});

describe('F1: a unit whose only open WR is outside the default filters (B62020 shape)', () => {
  it('findOpenWO returns the open PLANNED WR', async () => {
    useRouter(B62020);
    const wo = await aap.findOpenWO('B62020');
    expect(wo && wo.id).toBe('svc-b6-open');
  });
  it('refreshUnit puts it on the row with _plannedPassOk true', async () => {
    const page = useRouter(B62020);
    const row = await aap.refreshUnit('B62020');
    expect(row.workRequestId).toBe('svc-b6-open');
    expect(row._plannedPassOk).toBe(true);
    expectNoNullBodies(page);
  });
  it('buildFleetDataset gives the row that WR through the per-unit fallback', async () => {
    const page = useRouter(B62020);
    const ds = await aap.buildFleetDataset({ domiciles: ['TST1'], withComments: false });
    const row = ds.rows.find((r) => r.equipmentId === 'B62020');
    expect(row).toBeTruthy();
    expect(row.workRequestId).toBe('svc-b6-open');
    expectNoNullBodies(page);
  });
});
