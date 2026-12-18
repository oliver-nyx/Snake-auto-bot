// Decoders for the live demo server's legacy v1 binary frames, mirroring the
// client's parsers in reference/main-yApYQoUP.js (_parseLegacyV4Tails / Spawn /
// Update / Sync / Foods / Kill, _parseMinimap). Little-endian throughout.
// Every decoder returns `exact`: the frame was consumed to its last byte with no
// overrun. Live captures use it to check these layouts frame by frame.

'use strict';

const TWO_PI = Math.PI * 2;
const OP = { INPUT: 73, TAILS: 84, FOODS: 70, KILL: 75, MINIMAP: 77 };
const TAIL = { SPAWN: 1, UPDATE: 2, CLEAR: 3, SYNC: 4 };
const utf8 = new TextDecoder();

class Reader {
  constructor(u8) {
    this.u8a = u8;
    this.v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this.o = 0;
  }
  get left() { return this.u8a.length - this.o; }
  u8() { return this.v.getUint8(this.o++); }
  u16() { const x = this.v.getUint16(this.o, true); this.o += 2; return x; }
  i16() { const x = this.v.getInt16(this.o, true); this.o += 2; return x; }
  f32() { const x = this.v.getFloat32(this.o, true); this.o += 4; return x; }
  // Same as the client: stops at the end of the frame instead of throwing.
  varint() {
    let r = 0, s = 0;
    while (this.o < this.u8a.length) {
      const b = this.u8a[this.o++];
      r += (b & 127) * 2 ** s;
      if (!(b & 128)) break;
      s += 7;
    }
    return r;
  }
  latin1(n) { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(this.u8a[this.o++]); return s; }
  utf8(n) { const s = utf8.decode(this.u8a.subarray(this.o, this.o + n)); this.o += n; return s; }
}

const toU8 = (p) => (p instanceof Uint8Array ? p : new Uint8Array(p.buffer || p, p.byteOffset || 0, p.byteLength));
const angleOf = (u16) => (u16 / 65536) * TWO_PI;

// 'T' ver 4: varint seq, serverTime, tick, count; per entry u8 kind, u8 idLen, id.
function decodeTails(payload) {
  const u8 = toU8(payload);
  const r = new Reader(u8);
  const out = { seq: 0, serverTime: 0, tick: 0, count: 0, entries: [], exact: false };
  try {
    if (r.u8() !== OP.TAILS || r.u8() !== 4) return null;
    out.seq = r.varint(); out.serverTime = r.varint(); out.tick = r.varint(); out.count = r.varint();
    for (let i = 0; i < out.count; i++) {
      if (r.left < 2) return out;
      const kind = r.u8();
      const idLen = r.u8();
      if (idLen === 0 || idLen > 32 || idLen > r.left) return out;
      const id = r.latin1(idLen);
      const e = { kind, id };
      if (kind === TAIL.SPAWN) {
        e.angle = angleOf(r.u16()); e.x = r.f32(); e.y = r.f32(); e.food = r.varint();
        e.skin = r.u8(); e.flags = r.u8();
        if (e.flags & 2) e.countdown = r.u8();
        if (e.flags & 4) e.cashoutWindow = r.u8();
        e.baseRadius = r.f32();
        const n = r.varint();
        if (n > 1000) return out;
        e.path = new Array(n);
        for (let k = 0; k < n; k++) e.path[k] = { x: r.f32(), y: r.f32() };
        // The client reads a name byte whenever the frame has bytes left.
        if (r.left > 0) {
          const nl = r.u8();
          if (nl > 0 && nl <= r.left) e.name = r.utf8(nl);
        }
      } else if (kind === TAIL.UPDATE) {
        e.angle = angleOf(r.u16());
        const fl = r.u8();
        e.boost = (fl & 1) !== 0;
        e.hasPos = (fl & 2) !== 0;
        if (e.hasPos) { e.x = r.f32(); e.y = r.f32(); }
      } else if (kind === TAIL.CLEAR) {
        // no payload
      } else if (kind === TAIL.SYNC) {
        e.angle = angleOf(r.u16()); e.x = r.f32(); e.y = r.f32(); e.food = r.varint();
        e.flags = r.u8();
        if (e.flags & 2) e.countdown = r.u8();
        if (e.flags & 4) e.cashoutWindow = r.u8();
        e.baseRadius = r.f32();
      } else {
        return out;
      }
      out.entries.push(e);
    }
    out.exact = r.left === 0;
  } catch (_) { /* RangeError: overrun, exact stays false */ }
  return out;
}

// 'F' ver 6: varint seq, prevSeq, serverTime, tick, version; adds (varint id,
// i16 x/10, i16 y/10, u8 value); removes (varint id).
function decodeFoods(payload) {
  const u8 = toU8(payload);
  const r = new Reader(u8);
  const out = { seq: 0, prevSeq: 0, serverTime: 0, tick: 0, version: 0, adds: [], removes: [], exact: false };
  try {
    if (r.u8() !== OP.FOODS || r.u8() !== 6) return null;
    out.seq = r.varint(); out.prevSeq = r.varint(); out.serverTime = r.varint(); out.tick = r.varint(); out.version = r.varint();
    const nAdd = r.varint();
    if (nAdd * 6 > r.left) return out;
    for (let i = 0; i < nAdd; i++) {
      const id = r.varint();
      out.adds.push({ id, x: r.i16() / 10, y: r.i16() / 10, value: r.u8() });
    }
    const nRem = r.varint();
    if (nRem > r.left) return out;
    for (let i = 0; i < nRem; i++) out.removes.push(r.varint());
    out.exact = r.left === 0;
  } catch (_) { /* overrun */ }
  return out;
}

// 'K' ver 1: varint seq; victim id (latin1) and name (utf8), killer id and
// name, each u8-length-prefixed; f32 x, f32 y; varint tick.
function decodeKill(payload) {
  const u8 = toU8(payload);
  const r = new Reader(u8);
  const out = { seq: 0, victimId: '', victimName: '', killerId: '', killerName: '', x: 0, y: 0, tick: 0, exact: false };
  try {
    if (r.u8() !== OP.KILL || r.u8() !== 1) return null;
    out.seq = r.varint();
    const vl = r.u8(); if (vl === 0 || vl > 32 || vl > r.left) return out;
    out.victimId = r.latin1(vl);
    const vn = r.u8(); if (vn > 0 && vn <= r.left) out.victimName = r.utf8(vn);
    const kl = r.u8(); if (kl > 32 || kl > r.left) return out;
    out.killerId = r.latin1(kl);
    const kn = r.u8(); if (kn > 0 && kn <= r.left) out.killerName = r.utf8(kn);
    out.x = r.f32(); out.y = r.f32();
    out.tick = r.varint();
    out.exact = r.left === 0;
  } catch (_) { /* overrun */ }
  return out;
}

// 'M': u8 ver 1, varint seq, u16 n; per snake i16 x/8, i16 y/8, u8 flags
// (size class &3, cashing out &4, golden ball &8). No ids. Live: the seq-0 frame
// of each connection carries ~1 KB more after the list, which the client ignores
// (`trailing` counts those bytes).
function decodeMinimap(payload) {
  const u8 = toU8(payload);
  const r = new Reader(u8);
  const out = { seq: 0, snakes: [], trailing: 0, exact: false };
  try {
    if (r.u8() !== OP.MINIMAP || r.u8() !== 1) return null;
    out.seq = r.varint();
    const n = r.u16();
    for (let i = 0; i < n; i++) {
      const x = r.i16() / 8, y = r.i16() / 8, f = r.u8();
      out.snakes.push({ x, y, sizeClass: f & 3, cashingOut: (f & 4) !== 0, golden: (f & 8) !== 0 });
    }
    out.trailing = r.left;
    out.exact = r.left === 0;
  } catch (_) { /* overrun */ }
  return out;
}

// Client input: u8 73, varint seq, i16 dx, i16 dy (unit vector ×32767), u8 boost.
function decodeInput(payload) {
  const u8 = toU8(payload);
  const r = new Reader(u8);
  try {
    if (r.u8() !== OP.INPUT) return null;
    const seq = r.varint(), dx = r.i16(), dy = r.i16(), boost = r.u8() !== 0;
    return { seq, dx, dy, dir: Math.atan2(dy, dx), mag: Math.hypot(dx, dy) / 32767, boost, exact: r.left === 0 };
  } catch (_) { return null; }
}

module.exports = { OP, TAIL, Reader, decodeTails, decodeFoods, decodeKill, decodeMinimap, decodeInput, angleOf };
