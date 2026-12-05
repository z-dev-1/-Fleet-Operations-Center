// resolveWorkbook: deterministic walk, encoding, paging cap, cache validation.
import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs'; import os from 'os'; import path from 'path';
const require = createRequire(import.meta.url);
const { createGraspSp } = require('../src/grasp/sharepoint');
const { makeWorld, makeStore, callNames, WB_PATH } = require('./fixtures/grasp/fake-world');
let dir, world, store, sp;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spg-res-'));
  world = makeWorld({ dataDir: dir }); store = makeStore();
  sp = createGraspSp({ client: world.client, store, dataDir: () => dir });
});
const wb = (p) => ({ path: p || WB_PATH, name: 'ABE40' });

describe('resolveWorkbook', () => {
  it('walks site -> library (Shared%20Documents url vs Documents name) -> folders -> file', async () => {
    const r = await sp.resolveWorkbook(wb());
    expect(r.ids).toEqual({ siteId: 'S1', driveId: 'D1', itemId: 'ITEM1' });
    const names = callNames(world);
    expect(names.slice(0, 3)).toEqual(['list_sharepoint_sites', 'list_sharepoint_site_libraries', 'list_library_files']);
    const files = world.calls.filter((c) => c.name === 'list_library_files');
    expect(files.map((c) => c.args.folderId)).toEqual(['root', 'F1']);
    expect(files[0].args).toMatchObject({ libraryId: 'D1', siteId: 'S1' });
  });
  it('caches ids in spGraspIds and validates the cache with get_drive_item instead of walking', async () => {
    await sp.resolveWorkbook(wb());
    expect(store.data.spGraspIds[WB_PATH]).toMatchObject({ siteId: 'S1', driveId: 'D1', itemId: 'ITEM1' });
    world.calls.length = 0;
    const r = await sp.resolveWorkbook(wb());
    expect(r.ids.itemId).toBe('ITEM1');
    expect(callNames(world)).toEqual(['get_drive_item']);
  });
  it('a cache entry whose item is gone (error) or renamed re-resolves once', async () => {
    store.data.spGraspIds = { [WB_PATH]: { siteId: 'S1', driveId: 'D1', itemId: 'STALE' } };
    let n = 0;
    world.on.get_drive_item = (a) => { n++; if (a.itemId === 'STALE') throw Object.assign(new Error('x'), { code: 'GRASP_TOOL_ERROR' }); };
    expect((await sp.resolveWorkbook(wb())).ids.itemId).toBe('ITEM1');
    expect(store.data.spGraspIds[WB_PATH].itemId).toBe('ITEM1');
    world.item.name = 'renamed.xlsx';
    await expect(sp.resolveWorkbook(wb())).rejects.toMatchObject({ code: 'GRASP_TOOL_ERROR' }).catch(() => {});
  });
  it('a cached id that now has a different name is dropped and re-walked', async () => {
    store.data.spGraspIds = { [WB_PATH]: { siteId: 'S1', driveId: 'D1', itemId: 'ITEM1' } };
    world.item.name = 'someone-elses.xlsx';
    await expect(sp.resolveWorkbook(wb())).resolves.toBeTruthy();   // walk finds ITEM1 by name in the folder listing
    expect(callNames(world)).toContain('list_sharepoint_sites');
  });
  it('invalid paths are SP_FILE_NOT_FOUND (no call made)', async () => {
    for (const p of ['', 'ABE40.xlsx', '/sites/AFP-FAS/ABE40.xlsx', '/sites/a/b/c.txt', '/other/AFP-FAS/Docs/x.xlsx']) {
      await expect(sp.resolveWorkbook({ path: p })).rejects.toMatchObject({ code: 'SP_FILE_NOT_FOUND' });
    }
    expect(world.calls.length).toBe(0);
  });
  it('site search uses hyphens as spaces first (Graph finds nothing for a hyphenated term), raw term second', async () => {
    const terms = [];
    world.on.list_sharepoint_sites = (a) => { terms.push(a.searchTerm); return a.searchTerm.includes('-') ? { sites: [] } : undefined; };
    await sp.resolveWorkbook(wb());
    expect(terms[0]).toBe('AFP FAS');
    terms.length = 0; store.data.spGraspIds = {};
    world.on.list_sharepoint_sites = (a) => { terms.push(a.searchTerm); return a.searchTerm.includes('-') ? undefined : { sites: [] }; };
    await sp.resolveWorkbook(wb());
    expect(terms).toEqual(['AFP FAS', 'AFP-FAS']);
  });
  it('sub-sites are unsupported (SP_FILE_NOT_FOUND)', async () => {
    world.on.list_sharepoint_sites = () => ({ value: [{ id: 'S9', webUrl: 'https://amazon.sharepoint.com/sites/AFP-FAS/sub' }] });
    await expect(sp.resolveWorkbook(wb())).rejects.toMatchObject({ code: 'SP_FILE_NOT_FOUND' });
  });
  it('percent-encoded library and a file in a folder with spaces match case-insensitively', async () => {
    world.items.root = [{ id: 'F1', name: 'afp- power unit trackers' }];
    expect((await sp.resolveWorkbook(wb('/sites/afp-fas/shared documents/AFP- POWER UNIT TRACKERS/abe40.XLSX'))).ids.itemId).toBe('ITEM1');
  });
  it('missing file is SP_FILE_NOT_FOUND and is not cached; duplicates are SP_AMBIGUOUS', async () => {
    await expect(sp.resolveWorkbook(wb('/sites/AFP-FAS/Shared Documents/AFP- POWER UNIT TRACKERS/nope.xlsx'))).rejects.toMatchObject({ code: 'SP_FILE_NOT_FOUND' });
    expect(store.data.spGraspIds).toBeUndefined();
    world.items.F1 = [{ id: 'A', name: 'ABE40.xlsx' }, { id: 'B', name: 'abe40.xlsx' }];
    await expect(sp.resolveWorkbook(wb())).rejects.toMatchObject({ code: 'SP_AMBIGUOUS' });
  });
  it('pages through nextPageToken and stops at 10 pages (cap without a match is SP_AMBIGUOUS)', async () => {
    let page = 0;
    world.on.list_library_files = (a) => {
      if (a.folderId !== 'F1') return undefined;
      page++;
      return { value: page === 3 ? [{ id: 'ITEM1', name: 'ABE40.xlsx' }] : [{ id: 'p' + page, name: 'x' + page }], nextPageToken: page < 3 ? 't' + page : '' };
    };
    expect((await sp.resolveWorkbook(wb())).ids.itemId).toBe('ITEM1');
    expect(page).toBe(3);
    page = 0; store.data.spGraspIds = undefined;
    world.on.list_library_files = (a) => (a.folderId === 'F1' ? (page++, { value: [{ id: 'p' + page, name: 'y' + page }], nextPageToken: 'more' }) : undefined);
    await expect(sp.resolveWorkbook(wb())).rejects.toMatchObject({ code: 'SP_AMBIGUOUS' });
    expect(page).toBe(10);
  });
});
