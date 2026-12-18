// Load the real built IIFE in a stubbed DOM and verify the input-frame hijack.
const fs = require('fs');
const path = require('path');

// --- minimal browser stubs -------------------------------------------------
const noopEl = {
  style: {}, id: '', innerText: '', offsetParent: null,
  appendChild() {}, getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
  dispatchEvent() {}, click() {}, getContext() { return null; },
};
global.window = global;
global.document = {
  body: { innerText: '' }, documentElement: noopEl,
  getElementById() { return null; }, createElement() { return { ...noopEl, style: {} }; },
  contains() { return false; }, querySelectorAll() { return []; },
};
global.localStorage = {
  _m: new Map(),
  getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
  setItem(k, v) { this._m.set(k, String(v)); },
  removeItem(k) { this._m.delete(k); },
};
global.requestAnimationFrame = () => 0;
global.location = { search: '?demo=true', hostname: 'play.01tech.viperroyale.com' };
class FakeWS {}
FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
global.WebSocket = FakeWS;
global.PointerEvent = class { constructor() {} };
global.MouseEvent = class { constructor() {} };

// Prevent the bot's intervals from doing anything meaningful during the test.
const realSetInterval = global.setInterval;
global.setInterval = () => 0;

// --- load the bot ----------------------------------------------------------
const abs = process.argv[2] || path.join(__dirname, '..', 'dist', 'bot-iife.js');
const src = fs.readFileSync(abs, 'utf8');
(0, eval)(src);
global.setInterval = realSetInterval;

const bot = global.__vrBot;
const patch = global.__vrPatchOutgoing;
let fail = 0;
const ok = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name); if (!cond) fail++; };

ok('__vrBot defined', !!bot);
ok('__vrPatchOutgoing defined', typeof patch === 'function');

// Build a client-shaped input frame: [73][varint seq=300][i16 dx][i16 dy][u8 boost]
// seq 300 -> LEB128 = 0xAC 0x02 (two bytes), exercises multi-byte varint skip.
function makeFrame(seq, dx, dy, boost) {
  const bytes = [73];
  let v = seq >>> 0;
  while (v >= 128) { bytes.push((v & 127) | 128); v >>>= 7; }
  bytes.push(v & 127);
  const headerLen = bytes.length;
  const buf = new ArrayBuffer(headerLen + 5);
  const u8 = new Uint8Array(buf);
  u8.set(bytes, 0);
  const dv = new DataView(buf);
  dv.setInt16(headerLen, dx, true);
  dv.setInt16(headerLen + 2, dy, true);
  dv.setUint8(headerLen + 4, boost);
  return { buf, headerLen, headerBytes: bytes.slice() };
}

bot.cfg.enabled = true;
const W = bot.world;
W.desiredValid = true; W.desiredDx = 1; W.desiredDy = 0; W.desiredBoost = false;

// 1) Steer a client frame: dx should become +32767, dy 0, boost 0; seq preserved.
{
  const { buf, headerLen, headerBytes } = makeFrame(300, -5000, 12000, 1);
  const ret = patch(buf);
  const u8 = new Uint8Array(ret);
  const dv = new DataView(ret);
  ok('1 returns same buffer', ret === buf);
  ok('1 opcode preserved', u8[0] === 73);
  ok('1 seq byte0 preserved', u8[1] === headerBytes[1]);
  ok('1 seq byte1 preserved', u8[2] === headerBytes[2]);
  ok('1 header len == 3', headerLen === 3);
  ok('1 dx -> +32767', dv.getInt16(headerLen, true) === 32767);
  ok('1 dy -> 0', dv.getInt16(headerLen + 2, true) === 0);
  ok('1 boost -> 0 (overrode client boost=1)', dv.getUint8(headerLen + 4) === 0);
  ok('1 sawGameInput set', W.sawGameInput === true);
  ok('1 lastGameInputAt set', W.lastGameInputAt > 0);
}

// 2) Diagonal desired -> both axes scaled, boost on.
{
  W.desiredDx = -0.5; W.desiredDy = 0.25; W.desiredBoost = true;
  const { buf, headerLen } = makeFrame(1, 0, 0, 0);
  patch(buf);
  const dv = new DataView(buf);
  ok('2 dx == round(-0.5*32767)', dv.getInt16(headerLen, true) === Math.round(-0.5 * 32767));
  ok('2 dy == round(0.25*32767)', dv.getInt16(headerLen + 2, true) === Math.round(0.25 * 32767));
  ok('2 boost -> 1', dv.getUint8(headerLen + 4) === 1);
}

// 3) desiredValid=false -> client frame left intact (only bookkeeping updates).
{
  W.desiredValid = false; W.desiredDx = 1; W.desiredDy = 1; W.desiredBoost = true;
  const { buf, headerLen } = makeFrame(1, 111, 222, 0);
  patch(buf);
  const dv = new DataView(buf);
  ok('3 dx untouched', dv.getInt16(headerLen, true) === 111);
  ok('3 dy untouched', dv.getInt16(headerLen + 2, true) === 222);
  ok('3 boost untouched', dv.getUint8(headerLen + 4) === 0);
}

// 4) enabled=false -> leave frames to the human.
{
  bot.cfg.enabled = false; W.desiredValid = true; W.desiredDx = 1; W.desiredDy = 0;
  const { buf, headerLen } = makeFrame(1, 333, 444, 0);
  patch(buf);
  const dv = new DataView(buf);
  ok('4 dx untouched when disabled', dv.getInt16(headerLen, true) === 333);
  bot.cfg.enabled = true;
}

// 5) Non-input binary frame (opcode != 73) passes through untouched.
{
  const buf = new ArrayBuffer(6);
  new Uint8Array(buf).set([1, 9, 9, 9, 9, 9]);
  const ret = patch(buf);
  ok('5 non-input returned unchanged', ret === buf && new Uint8Array(ret)[3] === 9);
}

// 6) String payload (JSON hello/ping) passes through untouched.
{
  const s = JSON.stringify({ type: 'hello', name: 'x' });
  ok('6 string returned unchanged', patch(s) === s);
}

// 7) Typed-array view with nonzero byteOffset handled correctly.
{
  W.desiredValid = true; W.desiredDx = 1; W.desiredDy = 0; W.desiredBoost = false;
  const backing = new ArrayBuffer(16);
  const view = new Uint8Array(backing, 4, 8); // [73][seq=1][dx][dy][boost]
  view.set([73, 1, 0, 0, 0, 0, 0, 0]);
  const dv = new DataView(backing, 4, 8);
  dv.setInt16(2, 100, true); dv.setInt16(4, 200, true);
  patch(view);
  ok('7 view dx steered', dv.getInt16(2, true) === 32767);
  ok('7 view backing offset intact', new Uint8Array(backing)[0] === 0);
}

console.log(fail === 0 ? '\nALL PASS' : `\n${fail} FAILED`);
process.exit(fail === 0 ? 0 : 1);
