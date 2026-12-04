'use strict';
/**
 * ipc/avatars.js — profile photos for the renderer (DESIGN 12.6).
 *
 *   avatars:get-many {ids:[<=200], size:72|192, have:{id:hash16}}
 *     -> {ok:true, avatars:{[id]: {hash, dataUrl} | null}}
 *   Ids whose `have` hash is current are left out; null means "show initials".
 *
 * Photos are fetched, validated and cached in the main process (src/slack/avatars.js). The renderer only ever
 * receives data: URLs. Input is validated at the boundary; extra keys are rejected; logs carry no URLs.
 */

const ID_RE = /^[A-Za-z0-9]{1,32}$/;
const HASH_RE = /^[0-9a-f]{16}$/;
const bad = (field) => ({ ok: false, code: 'INVALID_INPUT', field });
const _isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function registerAvatarsHandlers(ctx, deps) {
  const d = deps || {};
  const handle = d.handle || require('./_safe').handle;
  const svc = d.avatars || require('../slack/avatars').defaultService();
  const MAX_IDS = 200;

  handle('avatars:get-many', async (_e, input) => {
    if (!_isPlain(input)) return bad('input');
    for (const k of Object.keys(input)) if (k !== 'ids' && k !== 'size' && k !== 'have') return bad(k);
    if (!Array.isArray(input.ids) || input.ids.length > MAX_IDS) return bad('ids');
    for (const id of input.ids) if (typeof id !== 'string' || !ID_RE.test(id)) return bad('ids');
    if (input.size !== 72 && input.size !== 192) return bad('size');
    let have = {};
    if (input.have !== undefined) {
      if (!_isPlain(input.have) || Object.keys(input.have).length > MAX_IDS) return bad('have');
      for (const [k, v] of Object.entries(input.have)) if (!ID_RE.test(k) || typeof v !== 'string' || !HASH_RE.test(v)) return bad('have');
      have = input.have;
    }
    const avatars = await svc.getMany({ ids: input.ids, size: input.size, have });
    return { ok: true, avatars };
  });
}

module.exports = { registerAvatarsHandlers };
