// tests/quick-codec.test.js
// AWS event-stream + CBOR codec used by the Quick page bridge (src/quick/bridge.js makeCodec, design 2.8).
import { describe, it, expect } from 'vitest';
import vm from 'vm';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const bridge = require('../src/quick/bridge');
const {
  makeCodec, crc32, cborDecode, decodeFrames, encodeFrame, normType, frameType, frameInner, frameDelta, frameIds, frameThread,
} = bridge;

const te = new TextEncoder();

// Builds a frame with arbitrary CBOR body bytes and string headers (test helper).
function rawFrame(bodyBytes, headers = { ':event-type': 'chunk' }) {
  const hb = [];
  for (const [k, v] of Object.entries(headers)) {
    const kb = te.encode(k), vb = te.encode(v);
    hb.push(kb.length, ...kb, 7, vb.length >> 8, vb.length & 255, ...vb);
  }
  const total = 12 + hb.length + bodyBytes.length + 4;
  const out = new Uint8Array(total), dv = new DataView(out.buffer);
  dv.setUint32(0, total); dv.setUint32(4, hb.length); dv.setUint32(8, crc32(out.subarray(0, 8)));
  out.set(hb, 12); out.set(bodyBytes, 12 + hb.length);
  dv.setUint32(total - 4, crc32(out.subarray(0, total - 4)));
  return out;
}

// probe2.js encFrame, copied verbatim for byte compatibility.
function probeEncFrame(obj) {
  const T = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; T[n] = c >>> 0; }
  const crc = (u8) => { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = T[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const json = te.encode(JSON.stringify(obj)), n = json.length;
  const bl = n < 24 ? [0x40 | n] : n < 256 ? [0x58, n] : n < 65536 ? [0x59, n >> 8, n & 255] : [0x5A, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  const head = [0xA1, 0x67, ...te.encode('payload'), ...bl];
  const body = new Uint8Array(head.length + n); body.set(head); body.set(json, head.length);
  const hdr = (k, v) => { const kb = te.encode(k), vb = te.encode(v); return [kb.length, ...kb, 7, vb.length >> 8, vb.length & 255, ...vb]; };
  const headers = new Uint8Array([...hdr(':event-type', 'rawInputEvent'), ...hdr(':content-type', 'application/cbor'), ...hdr(':message-type', 'event')]);
  const total = 12 + headers.length + body.length + 4, out = new Uint8Array(total), dv = new DataView(out.buffer);
  dv.setUint32(0, total); dv.setUint32(4, headers.length); dv.setUint32(8, crc(out.subarray(0, 8)));
  out.set(headers, 12); out.set(body, 12 + headers.length);
  dv.setUint32(total - 4, crc(out.subarray(0, total - 4)));
  return out;
}

describe('quick codec', () => {
  it('CRC32 known vector', () => {
    expect(crc32(te.encode('123456789'))).toBe(0xCBF43926);
  });

  it('encodeFrame → decodeFrames round trip keeps headers and CBOR payload', () => {
    const obj = { type: 'user_message', payload: { text: 'hi', n: 3, nested: { a: [1, 2] } } };
    const { frames, badFrames } = decodeFrames(encodeFrame(obj));
    expect(badFrames).toBe(0);
    expect(frames).toHaveLength(1);
    expect(frames[0].headers).toEqual({ ':event-type': 'rawInputEvent', ':content-type': 'application/cbor', ':message-type': 'event' });
    expect(frames[0].payload).toEqual({ payload: obj });
  });

  it('encodeFrame is byte-compatible with probe2 encFrame (short, medium and long bodies)', () => {
    for (const s of ['', 'x'.repeat(200), 'y'.repeat(5000), 'z'.repeat(70000)]) {
      const obj = { type: 'user_message', payload: { text: s } };
      expect(Array.from(encodeFrame(obj))).toEqual(Array.from(probeEncFrame(obj)));
    }
  });

  it('decodes several concatenated frames and skips one with a corrupt CRC', () => {
    const a = encodeFrame({ type: 'a' }), b = encodeFrame({ type: 'b' }), c = encodeFrame({ type: 'c' });
    b[b.length - 6] ^= 0xFF; // corrupt body → message CRC mismatch
    const all = new Uint8Array(a.length + b.length + c.length);
    all.set(a); all.set(b, a.length); all.set(c, a.length + b.length);
    const { frames, badFrames } = decodeFrames(all);
    expect(badFrames).toBe(1);
    expect(frames.map((f) => f.payload.payload.type)).toEqual(['a', 'c']);
  });

  it('a corrupt prelude CRC stops decoding and counts a bad frame', () => {
    const a = encodeFrame({ type: 'a' });
    a[9] ^= 0xFF;
    expect(decodeFrames(a)).toEqual({ frames: [], badFrames: 1 });
  });

  it('indefinite-length CBOR maps, arrays and strings', () => {
    // {_ "k": [_ 1, 2], "s": (_ "ab", "cd"), "b": (_ h'01', h'02') }
    const bytes = new Uint8Array([
      0xBF,
      0x61, 0x6B, 0x9F, 0x01, 0x02, 0xFF,
      0x61, 0x73, 0x7F, 0x62, 0x61, 0x62, 0x62, 0x63, 0x64, 0xFF,
      0x61, 0x62, 0x5F, 0x41, 0x01, 0x41, 0x02, 0xFF,
      0xFF,
    ]);
    const v = cborDecode(bytes);
    expect(v.k).toEqual([1, 2]);
    expect(v.s).toBe('abcd');
    expect(Array.from(v.b)).toEqual([1, 2]);
  });

  it('CBOR scalars: negative ints, floats, booleans, null, tags', () => {
    expect(cborDecode(new Uint8Array([0x20]))).toBe(-1);
    expect(cborDecode(new Uint8Array([0x19, 0x01, 0x00]))).toBe(256);
    expect(cborDecode(new Uint8Array([0xF5]))).toBe(true);
    expect(cborDecode(new Uint8Array([0xF4]))).toBe(false);
    expect(cborDecode(new Uint8Array([0xF6]))).toBe(null);
    expect(cborDecode(new Uint8Array([0xF9, 0x3C, 0x00]))).toBe(1);
    expect(cborDecode(new Uint8Array([0xFB, 0x3F, 0xF8, 0, 0, 0, 0, 0, 0]))).toBe(1.5);
    expect(cborDecode(new Uint8Array([0xC1, 0x01]))).toBe(1);
  });

  it('unwraps byte strings and strings containing JSON', () => {
    const json = te.encode(JSON.stringify({ type: 'text_delta', payload: '{"delta":"hi"}' }));
    // {"payload": h'<json>'}
    const body = new Uint8Array([0xA1, 0x67, ...te.encode('payload'), 0x58, json.length, ...json]);
    const { frames } = decodeFrames(rawFrame(body));
    expect(frames[0].payload).toEqual({ payload: { type: 'text_delta', payload: { delta: 'hi' } } });
  });

  it('frameType normalizes spelling variants and falls back to the event-type header', () => {
    const f = (type) => ({ headers: {}, payload: { payload: { type } } });
    expect(frameType(f('message_complete'))).toBe('messagecomplete');
    expect(frameType(f('MessageComplete'))).toBe('messagecomplete');
    expect(frameType(f('message-complete'))).toBe('messagecomplete');
    expect(frameType({ headers: {}, payload: { type: 'Text_Delta' } })).toBe('textdelta');
    expect(frameType({ headers: { ':event-type': 'Ping' }, payload: null })).toBe('ping');
    expect(normType(' A-b_C ')).toBe('abc');
  });

  it('frameInner, frameDelta, frameIds and frameThread across the 3 nesting levels', () => {
    const lvl3 = { headers: {}, payload: { payload: { type: 't', payload: { delta: 'd3', thread_id: 'T3', message_id: 'M3' } } } };
    const lvl2 = { headers: {}, payload: { payload: { text: 'd2', threadId: 'T2' } } };
    const lvl1 = { headers: {}, payload: { content: 'd1', traceId: 'R1' } };
    expect(frameDelta(frameInner(lvl3))).toBe('d3');
    expect(frameDelta(frameInner(lvl2))).toBe('d2');
    expect(frameDelta(frameInner(lvl1))).toBe('d1');
    expect(frameDelta({ delta: 5 })).toBe('');
    expect(frameIds(frameInner(lvl3)).sort()).toEqual(['M3', 'T3']);
    expect(frameThread(frameInner(lvl3))).toBe('T3');
    expect(frameThread(frameInner(lvl2))).toBe('T2');
    expect(frameThread(frameInner(lvl1))).toBeNull();
    const nested = { message: { messageId: 'N2', parent_message_id: 'P2', thread_id: 'TN' }, user_message_id: 'U1', trace_id: 'R2', other: 'x' };
    expect(frameIds(nested).sort()).toEqual(['N2', 'P2', 'R2', 'TN', 'U1']);
    expect(frameThread(nested)).toBe('TN');
    expect(frameIds({ a: { b: { message_id: 'too-deep' } } })).toEqual([]);
  });

  it('exported codec functions are makeCodec() functions with identical output', () => {
    expect(typeof bridge.crc32).toBe('function');
    const fresh = makeCodec();
    expect(Object.keys(fresh).sort()).toEqual(
      ['cborDecode', 'crc32', 'decodeFrames', 'encodeFrame', 'frameDelta', 'frameIds', 'frameInner', 'frameThread', 'frameType', 'normType'],
    );
    const obj = { type: 'user_message', payload: { text: 'same' } };
    expect(Array.from(fresh.encodeFrame(obj))).toEqual(Array.from(bridge.encodeFrame(obj)));
    expect(bridge.encodeFrame.toString()).toBe(fresh.encodeFrame.toString());
  });

  it('makeCodec.toString() is self-contained in a fresh vm context', () => {
    const ctx = vm.createContext({ TextEncoder, TextDecoder });
    const c = vm.runInContext('(' + makeCodec.toString() + ')()', ctx);
    expect(c.crc32(te.encode('123456789'))).toBe(0xCBF43926);
    const obj = { type: 'x', payload: { a: 1 } };
    const bytes = c.encodeFrame(obj);
    expect(Array.from(bytes)).toEqual(Array.from(encodeFrame(obj)));
    const { frames } = c.decodeFrames(bytes);
    expect(JSON.parse(JSON.stringify(frames[0].payload))).toEqual({ payload: obj });
  });
});
