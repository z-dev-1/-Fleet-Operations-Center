/**
 * avatar.js — person avatars for the Contact Book (DESIGN 12.6).
 *
 * A photo arrives from the main process as a data: URL (window.avatars.getMany); the renderer never fetches a
 * photo and never sees a Slack photo URL. Without a photo (bot, user_not_found, rejected host, failed fetch,
 * no URL, or not loaded yet) the avatar is initials on a background colour derived from the Slack id.
 *
 * Pure builders (avatarHtml, initialsOf, bgFor) are DOM-free so they can be unit-tested; createAvatarCache and
 * hydrate touch the DOM only through the root element they are given.
 */

/** HTML-escape text before rendering. */
export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** First letters of up to two words of the name; '?' when there is nothing to show. */
export function initialsOf(name) {
  const words = String(name == null ? '' : name).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = (w) => (Array.from(w.replace(/^[^\p{L}\p{N}]+/u, ''))[0] || '');
  const letters = (words.length === 1 ? [first(words[0])] : [first(words[0]), first(words[words.length - 1])]).join('');
  return letters ? letters.toUpperCase() : '?';
}

/** Deterministic background colour from the Slack id (or the name when there is no id). */
export function bgFor(key) {
  const s = String(key == null ? '' : key);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return 'hsl(' + (h % 360) + ' 45% 38%)';
}

// Only an inline image is ever put in an img src.
const DATA_IMG_RE = /^data:image\/(jpeg|png|gif|webp);base64,[A-Za-z0-9+/=]+$/;

/**
 * avatarHtml({id, name, size, dataUrl}) -> HTML string. With a valid image data URL it renders an <img>; otherwise
 * the initials circle. Both carry data-avatar-id so hydrate() can swap in a photo once it has loaded.
 */
export function avatarHtml(o) {
  const a = o || {};
  const px = a.size === 192 ? 192 : 72;
  const id = a.id ? String(a.id) : '';
  const attrs = ' data-avatar-id="' + esc(id) + '" data-avatar-size="' + px + '"';
  if (typeof a.dataUrl === 'string' && DATA_IMG_RE.test(a.dataUrl)) {
    return '<img class="cb-avatar cb-avatar-photo"' + attrs + ' alt="" src="' + esc(a.dataUrl) + '">';
  }
  return '<span class="cb-avatar cb-avatar-initials"' + attrs + ' aria-hidden="true" style="background:' + esc(bgFor(id || a.name)) + '">' +
    esc(initialsOf(a.name)) + '</span>';
}

/**
 * createAvatarCache(api) -> {get, load}. `api` is window.avatars. The cache is a Map(id -> {hash, dataUrl|null});
 * it sends the hashes it already holds so main only returns photos that changed.
 */
export function createAvatarCache(api) {
  const map = new Map();
  return {
    get(id) { return map.get(id) || null; },
    async load(ids, size) {
      const want = Array.from(new Set((ids || []).filter((x) => typeof x === 'string' && x))).slice(0, 200);
      if (!api || typeof api.getMany !== 'function' || !want.length) return map;
      const have = {};
      for (const id of want) { const e = map.get(id); if (e && e.hash) have[id] = e.hash; }
      let res = null;
      try { res = await api.getMany({ ids: want, size: size === 192 ? 192 : 72, have }); } catch (_) { res = null; }
      if (!res || res.ok !== true || !res.avatars) return map;
      for (const id of want) {
        if (!Object.prototype.hasOwnProperty.call(res.avatars, id)) continue;   // unchanged, keep what we hold
        const v = res.avatars[id];
        map.set(id, v && typeof v.dataUrl === 'string' && DATA_IMG_RE.test(v.dataUrl) ? { hash: v.hash, dataUrl: v.dataUrl } : { hash: '', dataUrl: null });
      }
      return map;
    },
  };
}

/**
 * hydrate(root, cache, size) — loads photos for every [data-avatar-id] initials circle under root and swaps each
 * circle for an <img> (src set once). Circles with no photo stay as they are.
 */
export async function hydrate(root, cache, size) {
  if (!root || typeof root.querySelectorAll !== 'function' || !cache) return 0;
  const spans = Array.from(root.querySelectorAll('.cb-avatar-initials[data-avatar-id]'));
  const ids = spans.map((el) => el.getAttribute('data-avatar-id')).filter(Boolean);
  if (!ids.length) return 0;
  await cache.load(ids, size);
  let n = 0;
  for (const el of spans) {
    const e = cache.get(el.getAttribute('data-avatar-id'));
    if (!e || !e.dataUrl || !el.parentNode || typeof document === 'undefined') continue;
    const img = document.createElement('img');
    img.className = 'cb-avatar cb-avatar-photo';
    img.setAttribute('data-avatar-id', el.getAttribute('data-avatar-id'));
    img.setAttribute('data-avatar-size', el.getAttribute('data-avatar-size') || '72');
    img.alt = '';
    img.src = e.dataUrl;
    el.parentNode.replaceChild(img, el);
    n++;
  }
  return n;
}
