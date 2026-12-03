// Settings → AI Config → Active AI: pure helpers + a tiny fake-document test
// (no jsdom in this repo). See renderer/src/js/views/ai-pref-logic.js.
import { describe, it, expect } from 'vitest';
import {
  AI_PREF_MODES, AKI_MODES, modeIncludesAki, prefHint, activeAiChipsHtml,
  akiUntrustedHtml, akiSettingsHtml, applyChipStyles, readAkiForm,
  mergeAiSettings, allowUntrustedAfterPick,
  QUICK_MODES, modeIncludesQuick, quickUntrustedHtml, quickSettingsHtml, readQuickForm, mergeQuickSettings, verifyEnvLabel, verifyCountsText, verifyLogLines,
} from '../renderer/src/js/views/ai-pref-logic.js';

const ORDER = ['auto', 'orcha', 'claude', 'balanced', 'balanced3', 'aki', 'aki-orcha', 'aki-claude',
  'quick', 'quick-orcha', 'quick-claude', 'balanced-all'];

function fakeDoc() {
  const els = {};
  ORDER.forEach((v) => { els['ai-chip-' + v] = { style: {} }; });
  return { els, getElementById: (id) => els[id] || null };
}

describe('Active AI chips', () => {
  it('has 12 modes in order with chip ids and labels', () => {
    expect(AI_PREF_MODES.map((m) => m.value)).toEqual(ORDER);
    AI_PREF_MODES.forEach((m) => expect(m.id).toBe('ai-chip-' + m.value));
    expect(AI_PREF_MODES.map((m) => m.label)).toEqual([
      'Auto (fallback chain)', 'Orcha only', 'Claude Code only', 'Balanced (Orcha + Claude)',
      'Balanced (all 3)', 'Aki only', 'Dual: Aki + Orcha', 'Dual: Aki + Claude',
      'Quick only', 'Dual: Quick + Orcha', 'Dual: Quick + Claude', 'Balanced (all 4)',
    ]);
  });

  it('Quick chips use the #38bdf8 accent and the design hints', () => {
    const html = activeAiChipsHtml();
    expect(html).toContain('value="quick" style="accent-color:#38bdf8"> Quick only');
    expect(html).toContain('value="balanced-all" style="accent-color:#38bdf8"> Balanced (all 4)');
    expect(prefHint('quick')).toBe('Quick only: every request goes to Amazon Quick. If Quick is down or not connected, Orcha and then Claude Code answer instead.');
    expect(prefHint('quick-orcha')).toContain('If both fail, Claude Code is tried once.');
    expect(prefHint('quick-claude')).toContain('If both fail, Orcha is tried.');
    expect(prefHint('balanced-all')).toBe('Runs Orcha, Claude, Aki and Quick as four lanes. Each request goes to the least-busy healthy lane, and if it fails the others are tried in turn.');
  });

  it('renders 12 labels with radio inputs in order, legacy labels verbatim', () => {
    const html = activeAiChipsHtml();
    const ids = [...html.matchAll(/<label [^>]*id="(ai-chip-[^"]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(ORDER.map((v) => 'ai-chip-' + v));
    const vals = [...html.matchAll(/<input type="radio" name="ai-pref" value="([^"]+)"/g)].map((m) => m[1]);
    expect(vals).toEqual(ORDER);
    expect(html).toContain('value="auto" style="accent-color:#58a6ff"> Auto (fallback chain)');
    expect(html).toContain('value="orcha" style="accent-color:#22c55e"> Orcha only');
    expect(html).toContain('value="claude" style="accent-color:#818cf8"> Claude Code only');
    expect(html).toContain('value="balanced" style="accent-color:#f0a800"> Balanced (Orcha + Claude)');
    expect(html).toContain('value="balanced3" style="accent-color:#f0a800"> Balanced (all 3)');
    expect(html).toContain('value="aki" style="accent-color:#f472b6"> Aki only');
  });

  it('legacy hints are unchanged and every mode has a hint', () => {
    expect(prefHint('auto')).toBe('Auto: tries Orcha first, falls back to Claude Code if quota is exceeded.');
    expect(prefHint('orcha')).toBe('Orcha only: no Claude fallback. AI is unavailable if Orcha quota runs out.');
    expect(prefHint('claude')).toBe('Claude Code only: skips Orcha, uses Cecelia shared Bedrock via claude -p.');
    expect(prefHint('balanced')).toBe('Balanced: runs Orcha + Claude as two lanes — when one is busy the next request uses the other, so work goes faster. If one is down, everything uses the other automatically.');
    ORDER.forEach((v) => expect(prefHint(v).length).toBeGreaterThan(10));
    expect(prefHint('nope')).toBe('');
  });

  it('applyChipStyles highlights only the picked chip (fake document)', () => {
    ORDER.forEach((pick) => {
      const doc = fakeDoc();
      applyChipStyles(doc, pick);
      ORDER.forEach((v) => {
        const s = doc.els['ai-chip-' + v].style;
        if (v === pick) {
          expect(s.borderColor).toBe('var(--acc)');
          expect(s.background).toBe('rgba(88,166,255,.08)');
        } else {
          expect(s.borderColor).toBe('var(--bdr)');
          expect(s.background).toBe('');
        }
      });
    });
  });

  it('applyChipStyles tolerates missing chips', () => {
    expect(() => applyChipStyles({ getElementById: () => null }, 'aki')).not.toThrow();
  });
});

describe('Aki untrusted checkbox + subsection', () => {
  it('renders the labeled checkbox', () => {
    const html = akiUntrustedHtml();
    expect(html).toContain('<input type="checkbox" id="ai-aki-untrusted">');
    expect(html).toContain('for="ai-aki-untrusted"');
    expect(html).toContain('Allow emails, attachments and links to go to Aki');
    expect(html).toContain('Used only when an Aki mode is selected.');
  });

  it('renders the Aki subsection fields', () => {
    const html = akiSettingsHtml();
    expect(html).toContain('🦊 Aki');
    expect(html).toContain('id="ai-aki-enabled"');
    expect(html).toContain('Aki lane enabled');
    expect(html).toMatch(/id="ai-aki-profile" placeholder="\(Aki default\)"/);
    expect(html).toMatch(/id="ai-aki-model" placeholder="\(Aki default\)"/);
    expect([...html.matchAll(/<option value="(\d)">/g)].map((m) => m[1])).toEqual(['1', '2', '3', '4']);
    expect(html).toContain('id="ai-aki-timeout" type="number"');
  });

  it('modeIncludesAki / AKI_MODES', () => {
    expect([...AKI_MODES]).toEqual(['balanced3', 'aki', 'aki-orcha', 'aki-claude', 'balanced-all']);
    expect(ORDER.filter(modeIncludesAki)).toEqual(['balanced3', 'aki', 'aki-orcha', 'aki-claude', 'balanced-all']);
  });

  it('modeIncludesQuick / QUICK_MODES', () => {
    expect([...QUICK_MODES]).toEqual(['quick', 'quick-orcha', 'quick-claude', 'balanced-all']);
    expect(ORDER.filter(modeIncludesQuick)).toEqual(['quick', 'quick-orcha', 'quick-claude', 'balanced-all']);
  });

  it('balanced-all ticks the Aki box like balanced3; Quick chips do not tick anything', () => {
    expect(allowUntrustedAfterPick(false, 'balanced-all')).toBe(true);
    expect(allowUntrustedAfterPick(false, 'balanced3')).toBe(true);
    ['quick', 'quick-orcha', 'quick-claude'].forEach((v) => expect(allowUntrustedAfterPick(false, v)).toBe(false));
  });

  it('allowUntrustedAfterPick truth table', () => {
    ORDER.forEach((v) => {
      const aki = AKI_MODES.includes(v);
      expect(allowUntrustedAfterPick(false, v)).toBe(aki);
      expect(allowUntrustedAfterPick(true, v)).toBe(true);
    });
  });
});

describe('Aki settings persistence', () => {
  const DEFAULTS = { enabled: true, allowUntrusted: false, profile: '', model: '', concurrency: 2, timeoutSec: 120 };

  it('readAkiForm defaults', () => {
    expect(readAkiForm({})).toEqual(DEFAULTS);
    expect(readAkiForm(null)).toEqual(DEFAULTS);
    expect(readAkiForm({ ai: { gateway: {} } })).toEqual(DEFAULTS);
  });

  it('readAkiForm reads and clamps', () => {
    expect(readAkiForm({ ai: { aki: {
      enabled: false, allowUntrusted: true, profile: 'fleet-specialist', model: 'claude-sonnet', concurrency: 4, timeoutMs: 300000,
    } } })).toEqual({ enabled: false, allowUntrusted: true, profile: 'fleet-specialist', model: 'claude-sonnet', concurrency: 4, timeoutSec: 300 });
    expect(readAkiForm({ ai: { aki: {
      allowUntrusted: 'yes', profile: '-x', model: 'a b', concurrency: 9, timeoutMs: 1000,
    } } })).toEqual(DEFAULTS);
    expect(readAkiForm({ ai: { aki: { concurrency: 0, timeoutMs: 9999999 } } })).toEqual(DEFAULTS);
  });

  it('mergeAiSettings keeps other ai keys and writes ai.aki', () => {
    const all = { other: 1, ai: { gateway: { dedupe: true }, dbrLookup: true } };
    const form = { enabled: true, allowUntrusted: true, profile: 'p1', model: 'm1', concurrency: 3, timeoutSec: 90 };
    const ai = mergeAiSettings(all, form);
    expect(ai.gateway).toEqual({ dedupe: true });
    expect(ai.dbrLookup).toBe(true);
    expect(ai.aki).toEqual({ enabled: true, allowUntrusted: true, profile: 'p1', model: 'm1', concurrency: 3, timeoutMs: 90000 });
    expect(all.ai.aki).toBeUndefined(); // input not mutated
    expect(readAkiForm({ ...all, ai })).toEqual(form); // round trip
  });

  it('mergeAiSettings sanitizes raw form values', () => {
    const ai = mergeAiSettings({}, { enabled: false, allowUntrusted: 1, profile: ' a b ', model: '', concurrency: NaN, timeoutSec: NaN });
    expect(ai.aki).toEqual({ enabled: false, allowUntrusted: false, profile: '', model: '', concurrency: 2, timeoutMs: 120000 });
  });
});

describe('Quick checkbox + subsection (AC17)', () => {
  it('renders the Quick untrusted checkbox, unchecked', () => {
    const html = quickUntrustedHtml();
    expect(html).toContain('<input type="checkbox" id="ai-quick-untrusted">');
    expect(html).not.toMatch(/id="ai-quick-untrusted"[^>]*checked/);
    expect(html).toContain('for="ai-quick-untrusted"');
    expect(html).toContain('Allow emails, attachments and links to go to Quick');
    expect(html).toContain('Quick keeps these chats in your Quick history for 365 days.');
  });

  it('renders the Quick subsection fields and buttons', () => {
    const html = quickSettingsHtml();
    expect(html).toContain('⚡ Amazon Quick');
    expect(html).toContain('id="ai-quick-enabled"');
    expect(html).toContain('Quick lane enabled');
    expect([...html.matchAll(/<option value="(\d)">/g)].map((m) => m[1])).toEqual(['1', '2']);
    expect(html).toContain('id="ai-quick-timeout" type="number" min="10" max="600"');
    expect(html).toMatch(/id="ai-quick-agent" placeholder="\(Quick default\)"/);
    expect(html).toContain('id="ai-quick-private"');
    expect(html).toContain('id="ai-quick-status"');
    expect(html).toContain('id="ai-quick-connect" style="font-size:11px">Connect Quick');
    expect(html).toContain('id="ai-quick-test" style="font-size:11px">Test Quick');
    expect(html).toContain('id="ai-quick-forget" style="font-size:11px">Forget');
    expect(html).toContain('Runs in a hidden signed-in window. Each request is a new Quick chat. Connect once: send any message in the window that opens.');
  });

  it('picking any Quick chip never ticks the Quick box (allowUntrustedAfterPick only drives the Aki box)', () => {
    // settings.js applies allowUntrustedAfterPick to #ai-aki-untrusted only; the
    // Quick box is left as it was for every pick.
    ORDER.forEach((v) => {
      const akiAfter = allowUntrustedAfterPick(false, v);
      expect(akiAfter).toBe(AKI_MODES.includes(v));
    });
    expect(allowUntrustedAfterPick(false, 'quick')).toBe(false);
  });
});

describe('Quick settings persistence (AC17)', () => {
  const QD = { enabled: true, allowUntrusted: false, concurrency: 2, timeoutSec: 120, agentId: '', privateMode: true, verify: 'important' };

  it('readQuickForm defaults', () => {
    expect(readQuickForm({})).toEqual(QD);
    expect(readQuickForm(null)).toEqual(QD);
    expect(readQuickForm({ ai: { aki: { enabled: false } } })).toEqual(QD);
  });

  it('readQuickForm reads valid values', () => {
    expect(readQuickForm({ ai: { quick: {
      enabled: false, allowUntrusted: true, concurrency: 1, timeoutMs: 300000, agentId: 'agent-1', privateMode: false, chatUrl: 'https://x.quicksight.aws.amazon.com/',
    } } })).toEqual({ enabled: false, allowUntrusted: true, concurrency: 1, timeoutSec: 300, agentId: 'agent-1', privateMode: false, verify: 'important' });
  });

  it('readQuickForm normalizes invalid values to defaults', () => {
    expect(readQuickForm({ ai: { quick: {
      allowUntrusted: 'yes', concurrency: 3, timeoutMs: 1000, agentId: '-bad id', privateMode: 'no',
    } } })).toEqual(QD);
    expect(readQuickForm({ ai: { quick: { concurrency: 0, timeoutMs: 9999999, agentId: 42 } } })).toEqual(QD);
  });

  it('mergeQuickSettings keeps chatUrl, other ai.quick keys and every other ai key', () => {
    const all = { other: 1, ai: { gateway: { dedupe: true }, dbrLookup: true, aki: { enabled: false },
      quick: { chatUrl: 'https://eu-west-1.quicksight.aws.amazon.com/sn/start/chat', extra: 'k', enabled: true } } };
    const form = { enabled: false, allowUntrusted: true, concurrency: 1, timeoutSec: 90, agentId: 'a.b', privateMode: false, verify: 'everything' };
    const ai = mergeQuickSettings(mergeAiSettings(all, readAkiForm(all)), form);
    expect(ai.gateway).toEqual({ dedupe: true });
    expect(ai.dbrLookup).toBe(true);
    expect(ai.aki.enabled).toBe(false);
    expect(ai.quick).toEqual({
      chatUrl: 'https://eu-west-1.quicksight.aws.amazon.com/sn/start/chat', extra: 'k',
      enabled: false, allowUntrusted: true, concurrency: 1, timeoutMs: 90000, agentId: 'a.b', privateMode: false, verify: 'everything',
    });
    expect(all.ai.quick.enabled).toBe(true); // input not mutated
    expect(readQuickForm({ ai })).toEqual(form); // round trip
  });

  it('mergeQuickSettings sanitizes raw form values and tolerates a missing ai object', () => {
    const ai = mergeQuickSettings(undefined, { enabled: true, allowUntrusted: 1, concurrency: NaN, timeoutSec: 5, agentId: ' a b ', privateMode: undefined });
    expect(ai.quick).toEqual({ enabled: true, allowUntrusted: false, concurrency: 2, timeoutMs: 120000, agentId: '', privateMode: true, verify: 'important' });
  });
  it('verify: reads the 3-value set, invalid becomes important, merge writes it and keeps chatUrl', () => {
    for (const v of ['off', 'important', 'everything']) expect(readQuickForm({ ai: { quick: { verify: v } } }).verify).toBe(v);
    expect(readQuickForm({ ai: { quick: { verify: 'EVERYTHING' } } }).verify).toBe('everything');
    for (const bad of ['maybe', 5, null, true, '']) expect(readQuickForm({ ai: { quick: { verify: bad } } }).verify).toBe('important');
    const ai = mergeQuickSettings({ quick: { chatUrl: 'https://a.quicksight.aws.amazon.com/' } }, { verify: 'off' });
    expect(ai.quick.verify).toBe('off');
    expect(ai.quick.chatUrl).toBe('https://a.quicksight.aws.amazon.com/');
  });
  it('renders the Verify answers select and containers', () => {
    const html = quickSettingsHtml();
    expect(html).toContain('id="ai-quick-verify"');
    expect(html).toContain('<option value="off">Off</option><option value="important">Important</option><option value="everything">Everything</option>');
    expect(html).toContain('id="ai-verify-counts"');
    expect(html).toContain('id="ai-verify-log"');
  });
  it('verifyEnvLabel / verifyCountsText / verifyLogLines', () => {
    expect(verifyEnvLabel('important', 'off')).toBe('effective: off (env override)');
    expect(verifyEnvLabel('important', 'important')).toBe('');
    expect(verifyEnvLabel('junk', 'important')).toBe('');
    expect(verifyEnvLabel('off', 'bad')).toBe('');
    const res = { ok: true, counts: { today: { checked: 3, corrected: 1, unverified: 2 } }, entries: [{ at: 0, kind: 'fleet-chat', badge: 'corrected', reason: 'ok' }, { kind: 'x', badge: 'unverified', reason: 'timeout' }] };
    expect(verifyCountsText(res, 0)).toBe('Today: 3 checked, 1 corrected, 2 unverified');
    expect(verifyCountsText(res, 4)).toContain('carrier briefing held (4 ticks)');
    expect(verifyCountsText({ ok: false })).toBe('');
    const lines = verifyLogLines(res);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('unverified (timeout)');
  });  it('verify: reads the 3-value set, invalid becomes important, merge writes it and keeps chatUrl', () => {
    for (const v of ['off', 'important', 'everything']) expect(readQuickForm({ ai: { quick: { verify: v } } }).verify).toBe(v);
    expect(readQuickForm({ ai: { quick: { verify: 'EVERYTHING' } } }).verify).toBe('everything');
    for (const bad of ['maybe', 5, null, true, '']) expect(readQuickForm({ ai: { quick: { verify: bad } } }).verify).toBe('important');
    const ai = mergeQuickSettings({ quick: { chatUrl: 'https://a.quicksight.aws.amazon.com/' } }, { verify: 'off' });
    expect(ai.quick.verify).toBe('off');
    expect(ai.quick.chatUrl).toBe('https://a.quicksight.aws.amazon.com/');
  });
  it('renders the Verify answers select and containers', () => {
    const html = quickSettingsHtml();
    expect(html).toContain('id="ai-quick-verify"');
    expect(html).toContain('<option value="off">Off</option><option value="important">Important</option><option value="everything">Everything</option>');
    expect(html).toContain('id="ai-verify-counts"');
    expect(html).toContain('id="ai-verify-log"');
  });
  it('verifyEnvLabel / verifyCountsText / verifyLogLines', () => {
    expect(verifyEnvLabel('important', 'off')).toBe('effective: off (env override)');
    expect(verifyEnvLabel('important', 'important')).toBe('');
    expect(verifyEnvLabel('junk', 'important')).toBe('');
    expect(verifyEnvLabel('off', 'bad')).toBe('');
    const res = { ok: true, counts: { today: { checked: 3, corrected: 1, unverified: 2 } }, entries: [{ at: 0, kind: 'fleet-chat', badge: 'corrected', reason: 'ok' }, { kind: 'x', badge: 'unverified', reason: 'timeout' }] };
    expect(verifyCountsText(res, 0)).toBe('Today: 3 checked, 1 corrected, 2 unverified');
    expect(verifyCountsText(res, 4)).toContain('carrier briefing held (4 ticks)');
    expect(verifyCountsText({ ok: false })).toBe('');
    const lines = verifyLogLines(res);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('unverified (timeout)');
  });
});
