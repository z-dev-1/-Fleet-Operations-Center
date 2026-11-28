// A4: decorative CSS animations pause while the window is blurred or hidden.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { init, PAUSED_CLASS } from '../renderer/src/js/motion-pause.js';

function fakeEnv({ hidden = false, focused = true } = {}) {
  const classes = new Set();
  const win = new EventTarget();
  const doc = new EventTarget();
  doc.hidden = hidden;
  doc.hasFocus = () => focused;
  doc.body = { classList: {
    toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); return on; },
    contains: (c) => classes.has(c),
  } };
  return { win, doc, paused: () => classes.has(PAUSED_CLASS) };
}

describe('motion-pause toggle', () => {
  it('starts running when focused and visible', () => {
    const e = fakeEnv();
    init(e.win, e.doc);
    expect(e.paused()).toBe(false);
  });
  it('starts paused when the window boots unfocused or hidden', () => {
    const a = fakeEnv({ focused: false }); init(a.win, a.doc); expect(a.paused()).toBe(true);
    const b = fakeEnv({ hidden: true });   init(b.win, b.doc); expect(b.paused()).toBe(true);
  });
  it('blur adds the class, focus removes it', () => {
    const e = fakeEnv();
    init(e.win, e.doc);
    e.win.dispatchEvent(new Event('blur'));
    expect(e.paused()).toBe(true);
    e.win.dispatchEvent(new Event('focus'));
    expect(e.paused()).toBe(false);
  });
  it('hidden adds the class, visible removes it', () => {
    const e = fakeEnv();
    init(e.win, e.doc);
    e.doc.hidden = true;  e.doc.dispatchEvent(new Event('visibilitychange'));
    expect(e.paused()).toBe(true);
    e.doc.hidden = false; e.doc.dispatchEvent(new Event('visibilitychange'));
    expect(e.paused()).toBe(false);
  });
  it('stays paused when visible but still blurred', () => {
    const e = fakeEnv();
    init(e.win, e.doc);
    e.win.dispatchEvent(new Event('blur'));
    e.doc.hidden = true;  e.doc.dispatchEvent(new Event('visibilitychange'));
    e.doc.hidden = false; e.doc.dispatchEvent(new Event('visibilitychange'));
    expect(e.paused()).toBe(true);
    e.win.dispatchEvent(new Event('focus'));
    expect(e.paused()).toBe(false);
  });
});

describe('motion-pause CSS coverage', () => {
  const root = path.join(__dirname, '..', 'renderer', 'src', 'css');
  for (const file of ['fleet.css', 'nexus-theme.css']) {
    it(file + ': every infinite animation selector is paused under body.motion-paused', () => {
      const css = fs.readFileSync(path.join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      const infinite = new Set();
      const re = /([^{}]+)\{([^{}]*)\}/g;
      let m;
      while ((m = re.exec(css))) {
        if (/(^|;)\s*animation(-iteration-count)?\s*:[^;]*infinite/.test(m[2])) {
          m[1].split(',').map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean).forEach(s => infinite.add(s));
        }
      }
      const paused = new Set();
      const pre = /([^{}]*body\.motion-paused[^{}]*)\{[^{}]*animation-play-state:\s*paused/g;
      while ((m = pre.exec(css))) {
        m[1].split(',').map(s => s.trim().replace(/\s+/g, ' '))
          .filter(s => s.startsWith('body.motion-paused '))
          .forEach(s => paused.add(s.slice('body.motion-paused '.length)));
      }
      expect(infinite.size).toBeGreaterThan(0);
      const missing = [...infinite].filter(s => !paused.has(s));
      expect(missing).toEqual([]);
      expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    });
  }
});
