// renderer/src/js/views/verify-badge.js -- Quick verify badges (pure, no DOM). Reuses the existing autopilot badge classes.
// null meta means "not verified or unknown": no badge is shown (absence never reads as a failed check).

const TEXT = Object.freeze({ checked: '\u2713 checked', corrected: '\u26A0 corrected', unverified: '\u26A0 unverified' });
const CLS = Object.freeze({ checked: 'ap-badge ap-badge--ok', corrected: 'ap-badge ap-badge--warn', unverified: 'ap-badge ap-badge--mute' });

/** verifyBadge(meta) -> { text, cls } | null. A held answer reads "unverified, held for approval". */
export function verifyBadge(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const b = meta.badge;
  if (!Object.prototype.hasOwnProperty.call(TEXT, b)) return null;
  const held = meta.hold === true && b === 'unverified';
  return { text: held ? TEXT[b] + ' \u00B7 held for approval' : TEXT[b], cls: CLS[b] };
}

/** badgeForRef(entries, ref) -> badge for the newest log entry whose ref matches, else null. */
export function badgeForRef(entries, ref) {
  if (!ref || !Array.isArray(entries)) return null;
  let best = null;
  for (const e of entries) {
    if (e && e.ref === ref && (!best || (e.at || 0) >= (best.at || 0))) best = e;
  }
  return best ? verifyBadge(best) : null;
}
