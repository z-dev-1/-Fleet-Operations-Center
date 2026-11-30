'use strict';
/**
 * quick/bridge.js — the page-side Amazon Quick bridge (design 2.3, 2.8).
 *
 * Three self-contained functions. None references anything outside its own
 * body, so each is inlined into the Quick page through toString():
 *   makeCodec()                          AWS event-stream + CBOR codec
 *   installBridge(win, cfg, lib, codec)  socket capture, ask/demux/completion
 *   bridgeSource(cfg)                    the script main injects into the page
 *
 * The page mints its own socket URL and token; the bridge never returns the
 * URL, the token or the workingSessionId to main (NFR1).
 */
const { makeTemplateLib } = require('./template');

function makeCodec() {
  const te = new TextEncoder();
  const td = new TextDecoder();

  const T = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    T[n] = c >>> 0;
  }
  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = T[(c ^ u8[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function halfFloat(h) {
    const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
    if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
    if (e === 31) return f ? NaN : s * Infinity;
    return s * Math.pow(2, e - 15) * (1 + f / 1024);
  }

  /** CBOR subset: major types 0-7, including indefinite-length items. */
  function cborDecode(u8) {
    let i = 0;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const need = (n) => { if (i + n > u8.length) throw new Error('cbor: truncated'); };
    const len = (ai) => {
      if (ai < 24) return ai;
      if (ai === 24) { need(1); return u8[i++]; }
      if (ai === 25) { need(2); i += 2; return dv.getUint16(i - 2); }
      if (ai === 26) { need(4); i += 4; return dv.getUint32(i - 4); }
      if (ai === 27) { need(8); i += 8; return Number(dv.getBigUint64(i - 8)); }
      throw new Error('cbor: unsupported length');
    };
    const brk = () => { need(1); if (u8[i] === 0xFF) { i++; return true; } return false; };
    const rd = () => {
      need(1);
      const b = u8[i++], mt = b >> 5, ai = b & 31;
      if (mt === 7) {
        if (ai === 20) return false;
        if (ai === 21) return true;
        if (ai === 22 || ai === 23) return null;
        if (ai === 24) { need(1); i++; return undefined; }
        if (ai === 25) { need(2); i += 2; return halfFloat(dv.getUint16(i - 2)); }
        if (ai === 26) { need(4); i += 4; return dv.getFloat32(i - 4); }
        if (ai === 27) { need(8); i += 8; return dv.getFloat64(i - 8); }
        if (ai < 20) return undefined;
        throw new Error('cbor: bad simple value');
      }
      if (ai === 31) {
        if (mt === 2) {
          const parts = [];
          while (!brk()) parts.push(rd());
          const total = parts.reduce((a, p) => a + p.length, 0);
          const o = new Uint8Array(total);
          let k = 0;
          for (const p of parts) { o.set(p, k); k += p.length; }
          return o;
        }
        if (mt === 3) { let s = ''; while (!brk()) s += rd(); return s; }
        if (mt === 4) { const a = []; while (!brk()) a.push(rd()); return a; }
        if (mt === 5) { const o = {}; while (!brk()) { const key = rd(); o[key] = rd(); } return o; }
        throw new Error('cbor: bad indefinite item');
      }
      const n = len(ai);
      if (mt === 0) return n;
      if (mt === 1) return -1 - n;
      if (mt === 2) { need(n); const s = u8.slice(i, i + n); i += n; return s; }
      if (mt === 3) { need(n); const s = td.decode(u8.subarray(i, i + n)); i += n; return s; }
      if (mt === 4) { const a = []; for (let k = 0; k < n; k++) a.push(rd()); return a; }
      if (mt === 5) { const o = {}; for (let k = 0; k < n; k++) { const key = rd(); o[key] = rd(); } return o; }
      return rd(); // mt 6: tag, value follows
    };
    return rd();
  }

  function unwrap(v) {
    if (v instanceof Uint8Array) {
      const s = td.decode(v);
      try { return unwrap(JSON.parse(s)); } catch { return s; }
    }
    if (typeof v === 'string' && /^[[{]/.test(v)) {
      try { return JSON.parse(v); } catch { return v; }
    }
    if (v && typeof v === 'object') for (const k in v) v[k] = unwrap(v[k]);
    return v;
  }

  /** Decodes AWS event-stream frames. Frames failing either CRC are skipped. */
  function decodeFrames(u8) {
    const frames = [];
    let badFrames = 0;
    let off = 0;
    while (off + 16 <= u8.length) {
      const dv = new DataView(u8.buffer, u8.byteOffset + off, u8.length - off);
      const total = dv.getUint32(0), hl = dv.getUint32(4);
      if (crc32(u8.subarray(off, off + 8)) !== dv.getUint32(8)) { badFrames++; break; }
      if (total < 16 || off + total > u8.length || 12 + hl > total - 4) { badFrames++; break; }
      const f = u8.subarray(off, off + total);
      const fdv = new DataView(f.buffer, f.byteOffset, f.byteLength);
      off += total;
      if (crc32(f.subarray(0, total - 4)) !== fdv.getUint32(total - 4)) { badFrames++; continue; }
      const headers = {};
      let p = 12;
      while (p < 12 + hl) {
        const nl = f[p++];
        const name = td.decode(f.subarray(p, p + nl)); p += nl;
        const t = f[p++];
        if (t === 0 || t === 1) headers[name] = t === 0;
        else if (t === 2) { headers[name] = fdv.getInt8(p); p += 1; }
        else if (t === 3) { headers[name] = fdv.getInt16(p); p += 2; }
        else if (t === 4) { headers[name] = fdv.getInt32(p); p += 4; }
        else if (t === 5 || t === 8) { headers[name] = Number(fdv.getBigInt64(p)); p += 8; }
        else if (t === 6 || t === 7) {
          const vl = fdv.getUint16(p); p += 2;
          headers[name] = t === 7 ? td.decode(f.subarray(p, p + vl)) : '[bytes]';
          p += vl;
        } else if (t === 9) { p += 16; }
        else break;
      }
      let payload = null;
      try {
        const body = f.subarray(12 + hl, total - 4);
        payload = body.length ? unwrap(cborDecode(body)) : null;
      } catch { payload = null; }
      frames.push({ headers, payload });
    }
    return { frames, badFrames };
  }

  /** Byte-compatible with probe2's encFrame. */
  function encodeFrame(obj) {
    const json = te.encode(JSON.stringify(obj)), n = json.length;
    const bl = n < 24 ? [0x40 | n]
      : n < 256 ? [0x58, n]
        : n < 65536 ? [0x59, n >> 8, n & 255]
          : [0x5A, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
    const head = [0xA1, 0x67, ...te.encode('payload'), ...bl];
    const body = new Uint8Array(head.length + n);
    body.set(head); body.set(json, head.length);
    const hdr = (k, v) => {
      const kb = te.encode(k), vb = te.encode(v);
      return [kb.length, ...kb, 7, vb.length >> 8, vb.length & 255, ...vb];
    };
    const headers = new Uint8Array([
      ...hdr(':event-type', 'rawInputEvent'),
      ...hdr(':content-type', 'application/cbor'),
      ...hdr(':message-type', 'event'),
    ]);
    const total = 12 + headers.length + body.length + 4;
    const out = new Uint8Array(total), dv = new DataView(out.buffer);
    dv.setUint32(0, total); dv.setUint32(4, headers.length); dv.setUint32(8, crc32(out.subarray(0, 8)));
    out.set(headers, 12); out.set(body, 12 + headers.length);
    dv.setUint32(total - 4, crc32(out.subarray(0, total - 4)));
    return out;
  }

  function normType(s) { return String(s || '').toLowerCase().replace(/[-_\s]/g, ''); }
  function frameType(f) {
    const p = f && f.payload;
    return normType(p?.payload?.type ?? p?.type ?? (f && f.headers ? f.headers[':event-type'] : ''));
  }
  function frameInner(f) {
    const p = f && f.payload;
    return p?.payload?.payload ?? p?.payload ?? p;
  }
  function frameDelta(inner) {
    if (!inner || typeof inner !== 'object') return '';
    const v = inner.delta ?? inner.text ?? inner.content ?? '';
    return typeof v === 'string' ? v : '';
  }
  const ID_KEYS = ['thread_id', 'threadId', 'message_id', 'messageId', 'parent_message_id', 'user_message_id', 'traceId', 'trace_id'];
  function levels(inner) {
    if (!inner || typeof inner !== 'object') return [];
    const out = [inner];
    for (const k of Object.keys(inner)) {
      const v = inner[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v);
    }
    return out;
  }
  function frameIds(inner) {
    const ids = [];
    for (const o of levels(inner)) {
      for (const k of ID_KEYS) {
        const v = o[k];
        if (typeof v === 'string' && v && !ids.includes(v)) ids.push(v);
      }
    }
    return ids;
  }
  function frameThread(inner) {
    for (const o of levels(inner)) {
      if (typeof o.thread_id === 'string') return o.thread_id;
      if (typeof o.threadId === 'string') return o.threadId;
    }
    return null;
  }

  return { crc32, cborDecode, decodeFrames, encodeFrame, normType, frameType, frameInner, frameDelta, frameIds, frameThread };
}

/**
 * Installs the bridge on `win` as a frozen, non-writable, non-configurable,
 * non-enumerable property `cfg.name`. Uses only its four parameters.
 * cfg: { name, maxActive (default 2), seed (boolean) }.
 */
function installBridge(win, cfg, lib, codec) {
  if (!win || !cfg || typeof cfg.name !== 'string' || !cfg.name) return;
  if (Object.getOwnPropertyDescriptor(win, cfg.name)) return;

  const DONE_SETTLE_MS = 1500;
  const TEXTDONE_SETTLE_MS = 3000;
  const SILENCE_MS = 30000;
  const FIRST_FRAME_MS = 45000;
  const RESPONSE_CAP = 200000;
  const TOMBSTONE_MS = 120000;
  const QUIET_MS = 3000;
  const QUIET_WAIT_MAX_MS = 15000;
  const BACKSTOP_EXTRA_MS = 5000;
  const TYPE_NAME_RE = /^[A-Za-z0-9_]{1,40}$/;
  const MAX_TYPES = 20;
  const maxActive = Number.isInteger(cfg.maxActive) && cfg.maxActive > 0 ? cfg.maxActive : 2;

  const START = new Set(['messagestart']);
  const DELTA = new Set(['textdelta']);
  const TEXTDONE = new Set(['textcomplete', 'textcompleted', 'textend']);
  const DONE = new Set(['messagecomplete', 'messagecompleted', 'messageend', 'messagestop']);
  const PING_RE = /ping|heartbeat|keepalive/;
  const ERR_RE = /error|exception|fault/;

  const setT = (fn, ms) => win.setTimeout(fn, ms);
  const clrT = (t) => { if (t) win.clearTimeout(t); };
  const now = () => win.Date.now();
  const uuid = () => win.crypto.randomUUID();

  let cur = null;          // current chat socket (newest wins)
  let curWsid = '';        // never returned from any method
  let template = null;
  let last = null;         // seed: inner payload of the last outgoing user_message
  let demux = true;
  let unattributed = 0;
  let badFrames = 0;
  let otherFrames = 0;
  let quietUntil = 0;
  let waiting = 0;
  let chain = null;
  const active = new Map();
  let tombstones = [];
  const chatSockets = new WeakSet();

  const Orig = win.WebSocket;
  const origSend = typeof Orig === 'function' && Orig.prototype ? Orig.prototype.send : null;

  function toU8(d) {
    if (!d || typeof d === 'string') return null;
    if (d instanceof Uint8Array) return d;
    if (Object.prototype.toString.call(d) === '[object ArrayBuffer]') return new Uint8Array(d);
    if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    return null;
  }
  const isBlob = (d) => !!d && typeof d === 'object' && typeof d.arrayBuffer === 'function';

  function onBytes(ws, data, fn) {
    if (isBlob(data)) {
      chain = (chain || Promise.resolve())
        .then(() => data.arrayBuffer())
        .then((ab) => fn(ws, new Uint8Array(ab)))
        .catch(() => {});
      return;
    }
    const u8 = toU8(data);
    if (!u8) return;
    if (chain) chain = chain.then(() => fn(ws, u8)).catch(() => {});
    else fn(ws, u8);
  }

  function handleIncoming(ws, u8) {
    let r;
    try { r = codec.decodeFrames(u8); } catch { badFrames++; return; }
    badFrames += r.badFrames;
    for (const f of r.frames) {
      try { handleFrame(f); } catch { /* one bad frame never breaks the bridge */ }
    }
  }

  function recordOutgoing(ws, u8) {
    let r;
    try { r = codec.decodeFrames(u8); } catch { return; }
    for (const f of r.frames) {
      if (codec.frameType(f) === 'usermessage') {
        const inner = codec.frameInner(f);
        if (inner && typeof inner === 'object') last = inner;
      }
    }
  }

  function register(ws, url) {
    let wsid = '';
    try { wsid = new URL(String(url)).searchParams.get('workingSessionId') || ''; } catch { wsid = ''; }
    cur = ws;
    curWsid = wsid;
    chatSockets.add(ws);
    ws.addEventListener('message', (e) => onBytes(ws, e && e.data, handleIncoming));
    ws.addEventListener('close', () => {
      for (const a of Array.from(active.values())) {
        if (a.ws === ws) finish(a, { ok: false, code: 'QUICK_SOCKET_DOWN' });
      }
    });
  }

  if (typeof Orig === 'function') {
    class QuickWS extends Orig {
      constructor(...args) {
        super(...args);
        let chat = false;
        try { chat = String(args[0]).includes('ChatBidirectionalStream'); } catch { chat = false; }
        if (chat) register(this, args[0]);
      }
    }
    for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
      if (Orig[k] !== undefined) Object.defineProperty(QuickWS, k, { value: Orig[k], enumerable: true });
    }
    win.WebSocket = QuickWS;
    if (cfg.seed === true && origSend) {
      Orig.prototype.send = function (d) {
        try { if (chatSockets.has(this)) onBytes(this, d, recordOutgoing); } catch { /* pass through */ }
        return origSend.apply(this, arguments);
      };
    }
  }

  function socketState() {
    if (!cur) return 'none';
    return cur.readyState === 1 ? 'open' : 'closed';
  }

  function pruneTombstones() {
    const t = now();
    tombstones = tombstones.filter((x) => x.until > t);
  }
  function tombstoned(ids) {
    pruneTombstones();
    return tombstones.some((x) => ids.some((i) => x.ids.has(i)));
  }
  function addType(set, name) {
    if (set.size < MAX_TYPES && TYPE_NAME_RE.test(name)) set.add(name);
  }
  function rawTypeName(f) {
    const p = f && f.payload;
    const raw = p?.payload?.type ?? p?.type ?? (f && f.headers ? f.headers[':event-type'] : '');
    const s = String(raw || '');
    return TYPE_NAME_RE.test(s) ? s : codec.normType(s);
  }
  function classifyErr(type, inner) {
    const code = inner && typeof inner.code === 'string' ? inner.code : '';
    return /throttl|limit|quota/i.test(type) || /throttl|limit|quota/i.test(code) ? 'QUICK_THROTTLED' : 'QUICK_SERVER_ERROR';
  }

  function finish(a, res) {
    if (!active.has(a.id)) return;
    active.delete(a.id);
    clrT(a.settleTimer); clrT(a.silenceTimer); clrT(a.firstTimer); clrT(a.backstop);
    a.settleTimer = a.silenceTimer = a.firstTimer = a.backstop = null;
    tombstones.push({ ids: new Set(a.ids), until: now() + TOMBSTONE_MS });
    const out = Object.assign({}, res, { demux, started: a.started, segments: a.segments, maxGapMs: a.maxGapMs });
    if (a.probe) {
      delete out.text;
      out.sawDelta = a.sawDelta;
      out.threadSeen = a.threadSeen;
      out.threadChanged = a.threadChanged;
      out.titleGenerated = a.titleGenerated;
      out.idMatched = a.idMatched;
      out.types = Array.from(a.types);
      out.otherTypes = Array.from(a.otherTypes);
    }
    a.resolve(out);
  }

  function openSegment(a) {
    a.segments++;
    a.cur = '';
    a.curFull = '';
    a.completed = false;
  }
  function cancelSettle(a) {
    clrT(a.settleTimer);
    a.settleTimer = null;
    a.settleKind = null;
  }
  function armSettle(a, kind, ms) {
    clrT(a.settleTimer);
    a.settleKind = kind;
    a.settleTimer = setT(() => {
      a.settleTimer = null;
      const text = a.curFull.length > a.cur.length ? a.curFull : a.cur;
      if (!text.trim()) finish(a, { ok: false, code: 'QUICK_EMPTY' });
      else finish(a, { ok: true, text });
    }, ms);
  }

  function processFrame(a, type, inner) {
    clrT(a.firstTimer); a.firstTimer = null;
    clrT(a.silenceTimer); a.silenceTimer = null;
    addType(a.types, type);
    const th = codec.frameThread(inner);
    if (typeof th === 'string') {
      a.threadSeen = true;
      if (th !== a.capturedThread) a.threadChanged = true;
    }
    if (ERR_RE.test(type) && !START.has(type) && !DELTA.has(type) && !TEXTDONE.has(type) && !DONE.has(type)) {
      finish(a, { ok: false, code: classifyErr(type, inner) });
      return;
    }
    if (START.has(type)) {
      a.started = true;
      if (a.lastDoneAt !== null) {
        a.maxGapMs = Math.max(a.maxGapMs, now() - a.lastDoneAt);
        a.lastDoneAt = null;
      }
      if (a.settleTimer) cancelSettle(a);
      if (a.segments === 0 || a.completed) openSegment(a);
    } else if (DELTA.has(type)) {
      if (a.settleTimer) cancelSettle(a);
      if (a.segments === 0 || a.completed) openSegment(a);
      const d = codec.frameDelta(inner);
      if (d) a.sawDelta = true;
      a.cur += d;
      a.total += d.length;
      if (a.total > RESPONSE_CAP) { finish(a, { ok: false, code: 'QUICK_RESPONSE_CAP' }); return; }
    } else if (TEXTDONE.has(type)) {
      if (a.segments === 0) openSegment(a);
      const full = inner && typeof inner === 'object'
        ? (typeof inner.text === 'string' ? inner.text : (typeof inner.content === 'string' ? inner.content : ''))
        : '';
      if (full.length > a.cur.length) a.curFull = full;
      a.completed = true;
      if (a.settleKind !== 'done') armSettle(a, 'text', TEXTDONE_SETTLE_MS);
    } else if (DONE.has(type)) {
      if (a.segments === 0) openSegment(a);
      a.completed = true;
      a.lastDoneAt = now();
      armSettle(a, 'done', DONE_SETTLE_MS);
    }
    if (active.has(a.id) && !a.settleTimer) {
      a.silenceTimer = setT(() => {
        a.silenceTimer = null;
        if (!a.settleTimer) finish(a, { ok: false, code: 'QUICK_INCOMPLETE' });
      }, SILENCE_MS);
    }
  }

  function handleFrame(f) {
    const type = codec.frameType(f);
    const isContent = START.has(type) || DELTA.has(type) || TEXTDONE.has(type) || DONE.has(type) || ERR_RE.test(type);
    if (PING_RE.test(type) || !isContent) {
      otherFrames++;
      if (!PING_RE.test(type)) {
        const name = rawTypeName(f);
        for (const a of active.values()) if (a.probe) addType(a.otherTypes, name);
      }
      // title_generated marks a new conversation. Attributed only when exactly
      // one ask is active, so it can never be credited to the wrong ask.
      if (type === 'titlegenerated' && active.size === 1) {
        const a = active.values().next().value;
        if (a.probe) {
          a.titleGenerated = true;
          const th = codec.frameThread(codec.frameInner(f));
          if (typeof th === 'string') {
            a.threadSeen = true;
            if (th !== a.capturedThread) a.threadChanged = true;
          }
        }
      }
      return;
    }
    const rawInner = codec.frameInner(f);
    const inner = rawInner && typeof rawInner === 'object' ? rawInner : {};
    const shared = new Set();
    for (const a of active.values()) if (a.shared) shared.add(a.shared);
    const ids = codec.frameIds(inner).filter((x) => !shared.has(x));
    const isErr = ERR_RE.test(type) && !START.has(type) && !DELTA.has(type) && !TEXTDONE.has(type) && !DONE.has(type);

    if (isErr && ids.length === 0 && active.size >= 2) {
      const code = classifyErr(type, inner);
      for (const a of Array.from(active.values())) finish(a, { ok: false, code });
      return;
    }
    if (ids.length && tombstoned(ids)) return;

    const list = Array.from(active.values());
    const matches = ids.length ? list.filter((a) => ids.some((i) => a.ids.has(i))) : [];
    if (matches.length === 1) {
      const a = matches[0];
      for (const i of ids) a.ids.add(i);
      a.idMatched = true;
      processFrame(a, type, inner);
      return;
    }
    if (matches.length === 0 && list.length === 1) {
      processFrame(list[0], type, inner);
      return;
    }
    if (list.length === 0) {
      if (!demux) quietUntil = now() + QUIET_MS;
      return;
    }
    demux = false;
    unattributed++;
    for (const a of list) finish(a, { ok: false, code: 'QUICK_DEMUX_LOST' });
  }

  // Builds and sends one user_message. Shared by ask and askProbe so the probe
  // and production frames come from the same code (AC31).
  function _send(o, threadMode) {
    const tpl = threadMode ? Object.assign({}, template, { threadMode }) : template;
    const threadId = uuid();
    const traceId = uuid();
    const message_id = 'msg-' + uuid().slice(0, 8);
    const payload = lib.buildUserMessage(tpl, {
      text: o.text, traceId, message_id, threadId,
      privateMode: o.privateMode, agentId: o.agentId, wsid: curWsid,
    });
    origSend.call(cur, codec.encodeFrame({ type: 'user_message', payload }));
    const ids = [traceId, message_id];
    if (tpl.threadKey && tpl.threadMode === 'fresh') ids.push(threadId);
    const tv = tpl.threadKey && tpl.payload ? tpl.payload[tpl.threadKey] : null;
    const shared = tpl.threadKey && tpl.threadMode === 'template' && typeof tv === 'string' && tv ? tv : null;
    return { ids, shared };
  }

  function sleep(ms) { return new Promise((r) => setT(r, ms)); }

  async function run(req, probe) {
    const r = req && typeof req === 'object' ? req : {};
    const fail = (code) => {
      const out = { ok: false, code, demux, started: false, segments: 0, maxGapMs: 0 };
      if (probe) Object.assign(out, { sawDelta: false, threadSeen: false, threadChanged: false, titleGenerated: false, idMatched: false, types: [], otherTypes: [] });
      return out;
    };
    if (active.size + waiting >= maxActive) return fail('QUICK_BUSY');
    if (quietUntil > now()) {
      waiting++;
      try {
        const deadline = now() + QUIET_WAIT_MAX_MS;
        while (quietUntil > now() && now() < deadline) {
          await sleep(Math.max(1, Math.min(quietUntil, deadline) - now()));
        }
      } finally { waiting--; }
      if (quietUntil > now()) return fail('QUICK_BUSY');
      if (active.size >= maxActive) return fail('QUICK_BUSY');
    }
    if (!cur || cur.readyState !== 1 || !origSend) return fail('QUICK_SOCKET_DOWN');
    if (!template) return fail('QUICK_NOT_CONFIGURED');
    const id = (!probe && typeof r.id === 'string' && r.id) ? r.id : 'p-' + uuid();
    if (active.has(id)) return fail('QUICK_BUSY');

    let sent;
    try {
      sent = _send(r, probe ? r.threadMode : null);
    } catch {
      return fail('QUICK_SOCKET_DOWN');
    }
    const timeoutMs = Number.isFinite(r.timeoutMs) && r.timeoutMs > 0 ? r.timeoutMs : 120000;
    return new Promise((resolve) => {
      const a = {
        id, ws: cur, probe, resolve,
        ids: new Set(sent.ids), shared: sent.shared,
        capturedThread: probe ? r.capturedThread : undefined,
        started: false, sawDelta: false, threadSeen: false, threadChanged: false,
        titleGenerated: false, idMatched: false,
        segments: 0, cur: '', curFull: '', completed: false, total: 0,
        lastDoneAt: null, maxGapMs: 0,
        types: new Set(), otherTypes: new Set(),
        settleTimer: null, settleKind: null, silenceTimer: null, firstTimer: null, backstop: null,
      };
      active.set(id, a);
      a.firstTimer = setT(() => { a.firstTimer = null; finish(a, { ok: false, code: 'QUICK_NO_RESPONSE' }); }, FIRST_FRAME_MS);
      a.backstop = setT(() => { a.backstop = null; finish(a, { ok: false, code: 'QUICK_TIMEOUT' }); }, timeoutMs + BACKSTOP_EXTRA_MS);
    });
  }

  const api = {
    /** Stores the template in a closure (never on window). */
    setTemplate(t) {
      template = t && typeof t === 'object' && t.payload && typeof t.payload === 'object' ? t : null;
      // Connect measured that replies don't carry the ask's ids: run one at a time.
      if (template && template.demux === false) demux = false;
      return !!template;
    },
    /** ask({id, text, agentId, privateMode, timeoutMs}) → result object (never rejects). */
    ask(req) { return run(req, false); },
    /**
     * askProbe({text, capturedThread, threadMode, privateMode, agentId, timeoutMs}), Connect only.
     * The reply's thread value never leaves the page: main passes capturedThread
     * (already in main from sanitizeTemplate) into askProbe, and only the boolean
     * threadChanged comes back. Returns no reply text.
     * Also returns titleGenerated (a title_generated frame arrived while this
     * probe was the only active ask) and idMatched (a content frame matched this
     * ask through its own ids).
     */
    askProbe(req) { return run(req, true); },
    cancel(id) {
      const a = active.get(id);
      if (!a) return false;
      finish(a, { ok: false, code: 'ABORTED' });
      if (!demux) quietUntil = now() + QUIET_MS;
      return true;
    },
    state() {
      return { socket: socketState(), template: !!template, active: active.size, demux, unattributed, badFrames, otherFrames };
    },
    /** Seed only: the last outgoing user_message, pre-sanitized in the page. */
    captured() {
      if (cfg.seed !== true || !last) return null;
      return lib.presanitize(last, curWsid);
    },
  };

  Object.defineProperty(win, cfg.name, { value: Object.freeze(api), writable: false, configurable: false, enumerable: false });
}

function bridgeSource(cfg) {
  return '(' + installBridge.toString() + ')(window,' + JSON.stringify(cfg) + ',(' +
    makeTemplateLib.toString() + ')(),(' + makeCodec.toString() + ')())';
}

module.exports = { ...makeCodec(), makeCodec, installBridge, bridgeSource };
