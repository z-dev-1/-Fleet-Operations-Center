// tests/verify-badge.test.js -- Quick verify badges (pure helpers, no DOM) and where they are wired.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { verifyBadge, badgeForRef } from '../renderer/src/js/views/verify-badge.js';
import { badgeHtml } from '../renderer/src/js/views/fleet-dbr-logic.js';
import { statusBlockHtml } from '../renderer/src/js/views/repair-timeline-logic.js';

describe('verifyBadge', () => {
  it('maps the three badges and reuses the autopilot badge classes', () => {
    expect(verifyBadge({ badge: 'checked' })).toEqual({ text: '\u2713 checked', cls: 'ap-badge ap-badge--ok' });
    expect(verifyBadge({ badge: 'corrected' })).toEqual({ text: '\u26A0 corrected', cls: 'ap-badge ap-badge--warn' });
    expect(verifyBadge({ badge: 'unverified' })).toEqual({ text: '\u26A0 unverified', cls: 'ap-badge ap-badge--mute' });
  });
  it('a held answer says so; non-unverified holds are ignored', () => {
    expect(verifyBadge({ badge: 'unverified', hold: true }).text).toBe('\u26A0 unverified \u00B7 held for approval');
    expect(verifyBadge({ badge: 'checked', hold: true }).text).toBe('\u2713 checked');
  });
  it('null, junk and unknown badges give no badge', () => {
    for (const m of [null, undefined, 5, 'x', {}, { badge: 'nope' }, { badge: null }]) expect(verifyBadge(m)).toBe(null);
  });
  it('badgeForRef matches by ref, takes the newest, and returns null when evicted or unknown', () => {
    const entries = [{ ref: 'fu-1', badge: 'unverified', at: 1 }, { ref: 'fu-1', badge: 'checked', at: 5 }, { ref: 'fu-2', badge: 'corrected', at: 3 }];
    expect(badgeForRef(entries, 'fu-1').text).toBe('\u2713 checked');
    expect(badgeForRef(entries, 'fu-2').text).toBe('\u26A0 corrected');
    expect(badgeForRef(entries, 'fu-3')).toBe(null);
    expect(badgeForRef(null, 'fu-1')).toBe(null);
    expect(badgeForRef(entries, '')).toBe(null);
  });
});

describe('surfaces', () => {
  it('DBR row badge shows the verify badge only when present', () => {
    const row = { draft: { state: 'ok', dataStatus: 'fresh' } };
    expect(badgeHtml(row, {})).toBe('<span class="fdbr-badge fdbr-badge--ok">\u2713 AI draft</span>');
    const v = badgeHtml({ draft: { state: 'ok', dataStatus: 'fresh', verify: { badge: 'corrected' } } }, {});
    expect(v).toContain('\u2713 AI draft');
    expect(v).toContain('\u26A0 corrected');
    expect(badgeHtml({ draft: { state: 'ok', dataStatus: 'fresh', verify: { badge: 'bogus' } } }, {})).toBe('<span class="fdbr-badge fdbr-badge--ok">\u2713 AI draft</span>');
  });
  it('timeline status block shows the verify badge only for a verified AI situation', () => {
    const mk = (sit) => ({ episode: { id: 1 }, status: { topLine: 'Repair', situation: sit, weOwe: [], lines: {} } });
    const plain = statusBlockHtml(mk({ method: 'ai', text: 'Waiting on parts' }));
    expect(plain).toContain('Waiting on parts');
    expect(plain).not.toContain('checked');
    const v = statusBlockHtml(mk({ method: 'ai', text: 'Waiting on parts', verify: { badge: 'checked' } }));
    expect(v).toContain('\u2713 checked');
  });
  it('autopilot cards and the FAB are wired to the helper', () => {
    const views = path.join(__dirname, '..', 'renderer', 'src', 'js');
    expect(fs.readFileSync(path.join(views, 'views', 'autopilot.js'), 'utf8')).toContain("badgeForRef(st.verifyEntries, c.id)");
    expect(fs.readFileSync(path.join(views, 'components', 'orcha-fab.js'), 'utf8')).toContain('verifyBadge(result && result.verify)');
  });
});
