// Slice 11: team-cache (team.info once per team id, 30-day cache, 1-day failure cache, schema once per 24 h).
// In-memory store, injected fake slack and clock. No network.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { createTeamCache, TEAM_OK_MS, TEAM_FAIL_MS, SCHEMA_MS } = require('../src/slack/team-cache');

function mk(over) {
  const data = {};
  const store = { load: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d), save: (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); } };
  let t = 1000000;
  const n = { info: 0, schema: 0, auth: 0 };
  const slack = Object.assign({
    fetchTeamInfo: async (id) => { n.info++; return { ok: true, team: { id, name: 'Org ' + id, domain: 'd' } }; },
    fetchTeamProfileSchema: async () => { n.schema++; return { ok: true, fields: [{ id: 'Xf1', label: 'Department' }] }; },
    checkLiveAuth: async () => { n.auth++; return { authenticated: true, teamId: 'TOWN' }; },
  }, over || {});
  const cache = createTeamCache({ store, slack, now: () => t });
  return { cache, n, store, advance: (ms) => { t += ms; } };
}

describe('team-cache', () => {
  it('looks a team up once and serves the cached name for 30 days (AC-17)', async () => {
    const h = mk();
    expect(await h.cache.companyFor('T9')).toBe('Org T9');
    expect(await h.cache.companyFor('T9')).toBe('Org T9');
    expect(h.n.info).toBe(1);
    h.advance(TEAM_OK_MS - 1000);
    await h.cache.companyFor('T9');
    expect(h.n.info).toBe(1);
    h.advance(2000);
    await h.cache.companyFor('T9');
    expect(h.n.info).toBe(2);
  });

  it('coalesces concurrent lookups of one team id', async () => {
    const h = mk();
    const r = await Promise.all([h.cache.companyFor('T9'), h.cache.companyFor('T9'), h.cache.companyFor('T9')]);
    expect(r).toEqual(['Org T9', 'Org T9', 'Org T9']);
    expect(h.n.info).toBe(1);
  });

  it('skips our own team unless the user is a stranger, and learns the own id from auth.test once', async () => {
    const h = mk();
    expect(await h.cache.companyFor('TOWN')).toBeNull();
    expect(await h.cache.companyFor('TOWN')).toBeNull();
    expect(h.n.info).toBe(0);
    expect(h.n.auth).toBe(1);
    expect(h.cache.ownTeamId()).toBe('TOWN');
    expect(await h.cache.companyFor('TOWN', { isStranger: true })).toBe('Org TOWN');
  });

  it('caches a failure for 1 day, then retries', async () => {
    let ok = false;
    const h = mk({ fetchTeamInfo: async () => { return ok ? { ok: true, team: { id: 'T9', name: 'Back', domain: '' } } : { ok: false, error: 'team_not_found' }; } });
    expect(await h.cache.companyFor('T9')).toBeNull();
    ok = true;
    expect(await h.cache.companyFor('T9')).toBeNull();           // still inside the failure window
    h.advance(TEAM_FAIL_MS + 1);
    expect(await h.cache.companyFor('T9')).toBe('Back');
  });

  it('rejects malformed team ids without a request', async () => {
    const h = mk();
    expect(await h.cache.companyFor('')).toBeNull();
    expect(await h.cache.companyFor('x; drop')).toBeNull();
    expect(await h.cache.companyFor(null)).toBeNull();
    expect(h.n.info).toBe(0);
  });

  it('fetches the field schema at most once per 24 hours unless forced', async () => {
    const h = mk();
    expect(await h.cache.schemaLabels()).toEqual({ Xf1: 'Department' });
    await h.cache.schemaLabels();
    expect(h.n.schema).toBe(1);
    await h.cache.schemaLabels({ force: true });
    expect(h.n.schema).toBe(2);
    h.advance(SCHEMA_MS + 1);
    await h.cache.schemaLabels();
    expect(h.n.schema).toBe(3);
  });

  it('keeps the last good schema when a refresh fails', async () => {
    let fail = false;
    const h = mk({ fetchTeamProfileSchema: async () => (fail ? { ok: false, error: 'x' } : { ok: true, fields: [{ id: 'A', label: 'Role' }] }) });
    await h.cache.schemaLabels();
    fail = true;
    expect(await h.cache.schemaLabels({ force: true })).toEqual({ A: 'Role' });
  });
});
