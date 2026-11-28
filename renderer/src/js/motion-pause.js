/**
 * motion-pause.js -- pause decorative CSS animations while nobody is looking.
 *
 * Toggles `motion-paused` on <body> when the window is blurred or the document
 * is hidden/minimized, and removes it when the window is focused AND visible.
 * fleet.css / nexus-theme.css map that class to `animation-play-state: paused`
 * on the infinite decorative animations. Only the visual pulsing stops: no
 * timers, data, or DOM content are touched, so every feature runs the same.
 */

export const PAUSED_CLASS = 'motion-paused';

/**
 * init(win, doc) -- wire window blur/focus + document visibilitychange.
 * Focus is tracked from the events themselves because document.hasFocus()
 * can still report true while the 'blur' event is being dispatched.
 * Returns the update function.
 */
export function init(win = window, doc = document) {
  let focused = typeof doc.hasFocus === 'function' ? doc.hasFocus() : true;
  const update = () => {
    const body = doc.body;
    if (!body || !body.classList) return;
    const paused = doc.hidden === true || !focused;
    body.classList.toggle(PAUSED_CLASS, paused);
  };
  win.addEventListener('blur',  () => { focused = false; update(); });
  win.addEventListener('focus', () => { focused = true;  update(); });
  doc.addEventListener('visibilitychange', update);
  update();
  return update;
}
