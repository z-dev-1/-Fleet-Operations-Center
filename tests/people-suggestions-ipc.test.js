import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-sugg-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const store = require('../src/store');
const cb = require('../src/services/contact-book');
const { registerPeopleHandlers } = require('../src/ipc/people');
const handlers = {};
registerPeopleHandlers({}, { handle: (ch, fn) => { handlers[ch] = fn; } });
const call = (ch, arg) => handlers[ch]({}, arg);
beforeEach(() => { store.save('contacts', []); store.save('contactAuditLog', []); });
afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('people:suggestions and people:dismiss-role-suggestion', () => {
  it('suggests only for unclassified Slack contacts and never writes', async () => {
    cb.upsert({ id: 'a', slackId: 'UA', name: 'Amy', email: 'amy@amazon.com', identityType: 'unknown' });
    cb.upsert({ id: 'b', slackId: 'UB', name: 'Bob', email: 'bob@amazon.com', identityType: 'internal' }, { operator: true, via: 'edit' });
    const before = JSON.stringify(store.load('contacts', []));
    const r = await call('people:suggestions');
    expect(r.ok).toBe(true);
    expect(Object.keys(r.suggestions)).toEqual(['a']);
    expect(r.suggestions.a.role).toBe('internal');
    expect(JSON.stringify(store.load('contacts', []))).toBe(before);
  });
  it('Not now hides the same suggestion until the role changes', async () => {
    cb.upsert({ id: 'a', slackId: 'UA', name: 'Amy', email: 'amy@amazon.com', identityType: 'unknown' });
    expect((await call('people:dismiss-role-suggestion', { id: 'a', role: 'internal' })).ok).toBe(true);
    expect((await call('people:suggestions')).suggestions).toEqual({});
  });
  it('people:migration-status returns only the step markers and the legacy-profile counts', async () => {
    store.save('contactsMigrationState', { legacyProfiles: { done: true, at: '2026-05-01T00:00:00Z', result: { merged: 3, created: 2, failures: 1 } }, vendorWipe: { done: false }, secret: 'x' });
    const r = await call('people:migration-status');
    expect(r.ok).toBe(true);
    expect(r.steps.legacyProfiles).toEqual({ done: true, at: '2026-05-01T00:00:00Z', result: { merged: 3, created: 2 } });
    expect(r.steps.vendorWipe.done).toBe(false);
    expect(JSON.stringify(r)).not.toContain('secret');
  });
  it('rejects bad input and extra keys', async () => {
    expect((await call('people:dismiss-role-suggestion', { id: 'a', role: 'internal', x: 1 })).code).toBe('INVALID_INPUT');
    expect((await call('people:dismiss-role-suggestion', { id: '', role: 'internal' })).code).toBe('INVALID_INPUT');
    expect((await call('people:dismiss-role-suggestion', { id: 'zz', role: 'internal' })).code).toBe('NOT_FOUND');
  });
});
