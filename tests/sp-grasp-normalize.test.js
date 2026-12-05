// normalizeItem / normalizeSite / normalizePage accept both key casings and %20 web urls.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { normalizeItem, normalizeSite, normalizePage, compareVersions, hasVersion } = require('../src/grasp/sharepoint');

describe('normalizeItem', () => {
  it('camelCase keys', () => {
    expect(normalizeItem({ id: 'a', name: 'n.xlsx', size: 12, eTag: 'E', cTag: 'C', lastModifiedDateTime: 'T', webUrl: 'https://x/y%20z' }))
      .toMatchObject({ id: 'a', name: 'n.xlsx', size: 12, eTag: 'E', cTag: 'C', lastModified: 'T', webUrl: 'https://x/y%20z', isFolder: false });
  });
  it('capitalized / lower keys', () => {
    expect(normalizeItem({ ID: 'a', Name: 'n', Size: '7', ETag: 'E', CTAG: 'C', LastModifiedDateTime: 'T', WebUrl: 'u', Folder: {} }))
      .toMatchObject({ id: 'a', name: 'n', size: 7, eTag: 'E', cTag: 'C', lastModified: 'T', webUrl: 'u', isFolder: true });
    expect(normalizeItem({ Id: 'q', etag: 'e', web_url: 'w' })).toMatchObject({ id: 'q', eTag: 'e', webUrl: 'w' });
  });
  it('missing fields come back empty / null, never undefined', () => {
    expect(normalizeItem({})).toEqual({ id: '', name: '', webUrl: '', size: null, eTag: '', cTag: '', lastModified: '', isFolder: false });
    expect(normalizeItem(null).id).toBe('');
  });
});
describe('normalizeSite / normalizePage', () => {
  it('site keys in both casings', () => {
    expect(normalizeSite({ Id: 's', WebUrl: 'u', DisplayName: 'D' })).toEqual({ id: 's', name: 'D', webUrl: 'u' });
  });
  it('page: bare array, wrapped array, and NextPageToken casing', () => {
    expect(normalizePage([{ id: 1 }])).toEqual({ items: [{ id: 1 }], nextPageToken: '' });
    expect(normalizePage({ value: [{ id: 1 }], NextPageToken: 'tok' })).toEqual({ items: [{ id: 1 }], nextPageToken: 'tok' });
    expect(normalizePage({ Files: [{ id: 2 }], nextPageToken: 't2' }).items).toEqual([{ id: 2 }]);
    expect(normalizePage('text').items).toEqual([]);
  });
});
describe('compareVersions', () => {
  const base = { eTag: '', cTag: '', lastModified: '', size: null };
  it('eTag first, then cTag, then lastModified+size', () => {
    expect(compareVersions({ ...base, eTag: 'a', cTag: 'x' }, { ...base, eTag: 'a', cTag: 'y' })).toBe('same');
    expect(compareVersions({ ...base, eTag: 'a' }, { ...base, eTag: 'b' })).toBe('changed');
    expect(compareVersions({ ...base, cTag: 'a' }, { ...base, cTag: 'b' })).toBe('changed');
    expect(compareVersions({ ...base, lastModified: 't', size: 1 }, { ...base, lastModified: 't', size: 1 })).toBe('same');
    expect(compareVersions({ ...base, lastModified: 't', size: 1 }, { ...base, lastModified: 't', size: 2 })).toBe('changed');
    expect(compareVersions({ ...base, lastModified: 't2', size: 1 }, { ...base, lastModified: 't', size: 1 })).toBe('changed');
  });
  it('nothing comparable is "none"', () => {
    expect(compareVersions(base, base)).toBe('none');
    expect(hasVersion(base)).toBe(false);
    expect(hasVersion({ ...base, lastModified: 't', size: 0 })).toBe(true);
  });
});
