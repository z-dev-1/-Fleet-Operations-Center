// tests/aperia-scope-panel-dom.test.js
// The Aperia panel's "Aperia: fetch only my domiciles/operators" toggle (ON by default): renders the state
// and the one-line hint from status().scope, and calls aperia.setScope. Mini DOM; fake window.aperia.
process.env.TZ = 'UTC';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { createMiniDocument } from './fixtures/mini-dom.js';

const m = vi.hoisted(() => {
  const s = { cur: null };
  const aperia = {
    login: vi.fn(async () => ({ ok: true })),
    logout: vi.fn(async () => ({ ok: true })),
    status: vi.fn(async () => s.cur),
    startAlerts: vi.fn(async () => ({ ok: true })),
    stopAlerts: vi.fn(async () => ({ ok: true })),
    pollNow: vi.fn(async () => ({ ok: true, newCount: 0 })),
    onAlert: vi.fn(() => () => {}),
    setShare: vi.fn(async () => ({ ok: true })),
    shareItems: vi.fn(async () => ({ ok: true, items: [] })),
    shareItem: vi.fn(async () => ({ ok: true })),
    setScope: vi.fn(async (p) => { s.cur = { ...s.cur, scope: { ...(s.cur.scope || {}), enabled: p.enabled, state: p.enabled ? 'pending' : 'off' } }; return { ok: true, scope: p.enabled }; }),
  };
  return { s, aperia };
});

const SCOPED = { enabled: true, state: 'scoped', unmatched: ['BUF'], unresolvedGroups: [], notInAperia: 3, builtAt: '2026-11-22T15:00:00.000Z',
  domiciles: [{ domicile: 'ABE40', accountIds: ['25102'] }, { domicile: 'AVP40', accountIds: ['25075'] }, { domicile: 'BUF', accountIds: [] }] };
const BASE = { ok: true, state: 'connected', alerts: 'polling', minutes: 5, lastPullAt: null, share: false, sharePending: 0 };

let doc, panel;
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const q = (sel) => doc.getElementById('aperia-panel-overlay').querySelector(sel);
const openPanel = async (ap = m.aperia) => { panel.open({ aperia: ap, document: doc }); await flush(); };

beforeAll(async () => {
  doc = createMiniDocument();
  globalThis.document = doc;
  panel = await import('../renderer/src/js/components/aperia-panel.js');
});
afterAll(() => { panel.close(); delete globalThis.document; });
beforeEach(() => { panel.close(); vi.clearAllMocks(); m.s.cur = { ...BASE, scope: { ...SCOPED } }; });

describe('Aperia panel: scoped fetch toggle', () => {
  it('renders ON with the domicile count and unmatched codes; opening calls only status()', async () => {
    await openPanel();
    expect(m.aperia.status).toHaveBeenCalledTimes(1);
    expect(m.aperia.setScope).not.toHaveBeenCalled();
    expect(q('#aperia-panel-scope-label').textContent).toBe('Aperia: fetch only my domiciles/operators');
    expect(q('#aperia-panel-scope-state').textContent).toBe('Aperia: fetch only my domiciles/operators: ON');
    expect(q('#aperia-panel-scope-note').textContent).toBe('2 domiciles scoped \u00b7 unmatched: BUF');
    expect(q('#aperia-panel-scope').textContent).toBe('Turn scoping OFF');
    expect(q('#aperia-panel-scope').disabled).toBe(false);
  });

  it('a status without scope reads ON (the default)', async () => {
    m.s.cur = { ...BASE };
    await openPanel();
    expect(q('#aperia-panel-scope-state').textContent).toBe('Aperia: fetch only my domiciles/operators: ON');
  });

  it('click -> setScope({ enabled:false }); the re-read flips it OFF; click again -> enabled:true', async () => {
    await openPanel();
    q('#aperia-panel-scope').click();
    await flush();
    expect(m.aperia.setScope).toHaveBeenCalledWith({ enabled: false });
    expect(q('#aperia-panel-scope-state').textContent).toBe('Aperia: fetch only my domiciles/operators: OFF');
    expect(q('#aperia-panel-scope').textContent).toBe('Turn scoping ON');
    q('#aperia-panel-scope').click();
    await flush();
    expect(m.aperia.setScope.mock.calls[1][0]).toEqual({ enabled: true });
    expect(q('#aperia-panel-scope-state').textContent).toBe('Aperia: fetch only my domiciles/operators: ON');
  });

  it('unverified state shows the fallback hint; without setScope the button is disabled', async () => {
    m.s.cur = { ...BASE, scope: { ...SCOPED, state: 'unverified' } };
    const { setScope, ...older } = m.aperia;
    await openPanel(older);
    expect(q('#aperia-panel-scope-note').textContent).toContain('full list');
    expect(q('#aperia-panel-scope').disabled).toBe(true);
  });
});
