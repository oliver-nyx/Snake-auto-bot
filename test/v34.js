// Offline checks for v3.4 fixes, driven through the real built IIFE's entry points.
const fs = require('fs');
const path = require('path');
const BOT = process.argv[2] || path.join(__dirname, '..', 'dist', 'bot-iife.js');

// ---- stubs ----------------------------------------------------------------
const intervals = [];
const realSetInterval = global.setInterval;
global.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
global.window = global;
let bodyText = '';
let buttons = [];
const el = () => ({ style: {}, appendChild() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), dispatchEvent() {} });
global.document = {
  get body() { return { innerText: bodyText, appendChild() {} }; },
  documentElement: el(),
  getElementById() { return null; },
  createElement() { return { ...el(), textContent: '' }; },
  contains() { return true; },
  querySelectorAll(sel) { return sel === 'button' ? buttons : []; },
};
global.localStorage = { m: new Map(), getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }, setItem(k, v) { this.m.set(k, String(v)); }, removeItem(k) { this.m.delete(k); } };
global.requestAnimationFrame = () => 0;
global.location = { search: '?demo=true&lang=en', hostname: 'play.01tech.viperroyale.com' };
global.PointerEvent = class { constructor(t) { this.type = t; } };
global.MouseEvent = class { constructor(t) { this.type = t; } };
const sentRaw = [];
class FakeWS {
  constructor(url) { this.url = url; this.readyState = 1; this.binaryType = 'blob'; }
  addEventListener() {}
  send(d) { sentRaw.push(d); }
}
FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
global.WebSocket = FakeWS;

(0, eval)(fs.readFileSync(BOT, 'utf8'));
global.setInterval = realSetInterval;

const bot = global.__vrBot, W = bot.world, P = bot.pure;
const attach = intervals.find((i) => i.ms === 500).fn;
const tick = intervals.find((i) => Math.abs(i.ms - 1000 / bot.cfg.tickHz) < 1).fn;
let fail = 0;
const ok = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === undefined ? '' : '   got: ' + JSON.stringify(extra))); if (!cond) fail++; };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// ---- A. border model (pure) -------------------------------------------------
{
  const b = { active: false, half: 0, target: 0, speed: 0, shrinkSpeed: 15, pending: '', pendingTarget: 0, startsIn: 0, at: 0 };
  ok('A1 inactive + missing fields -> ignored', P.applyBorderState(b, { speed: 5 }, 0) === false && !b.active);
  P.applyBorderState(b, { half_size: 3000, target_half_size: 3000, speed: 0 }, 0);
  ok('A2 steady border active at 3000', b.active && b.half === 3000);
  ok('A3 steady projection unchanged', P.projectBorderHalf(b, 100) === 3000);
  P.applyBorderState(b, { half_size: 3000, target_half_size: 2000, speed: 50 }, 0);
  ok('A4 shrinking: 2s -> 2900', P.projectBorderHalf(b, 2) === 2900, P.projectBorderHalf(b, 2));
  ok('A5 shrinking clamps at target', P.projectBorderHalf(b, 1000) === 2000);
  ok('A6 shrinkSpeed learned from shrink', b.shrinkSpeed === 50);
  P.applyBorderState(b, { half_size: 2000, target_half_size: 2000, speed: 0, pending: 'shrink', pending_target_half_size: 1500, starts_in_sec: 5 }, 0);
  ok('A7 pending shrink: frozen before start', P.projectBorderHalf(b, 4.9) === 2000);
  ok('A8 pending shrink: exactly at start', P.projectBorderHalf(b, 5) === 2000);
  ok('A9 pending shrink: 2s after start at learned 50/s', P.projectBorderHalf(b, 7) === 1900, P.projectBorderHalf(b, 7));
  ok('A10 pending shrink clamps at pending target', P.projectBorderHalf(b, 500) === 1500);
  P.applyBorderState(b, { half_size: 1500, target_half_size: 1500, speed: 0, pending: 'grow', pending_target_half_size: 2500, starts_in_sec: 1 }, 0);
  ok('A11 pending grow never moves (client tick)', P.projectBorderHalf(b, 60) === 1500);
  ok('A12 string numbers accepted', P.applyBorderState(b, { half_size: '1400', target_half_size: '1400' }, 0) && b.half === 1400);
}

// ---- B. edge metric + replay labels (pure) ---------------------------------
ok('B1 square metric uses max(|x|,|y|)', near(P.edgeFraction(100, -2000, 2500), 0.8));
ok('B2 corner is 1.0 not 1.414', near(P.edgeFraction(1000, 1000, 1000), 1));
const L = P.isFreeReplayLabel;
ok('B3 "PLAY AGAIN · FREE" (CSS upper)', L('PLAY AGAIN · FREE', false));
ok('B4 "Play Again · Free"', L('Play Again · Free', false));
ok('B5 whitespace-normalized', L('  Play   Again ·  Free ', false));
ok('B6 bare "Play Again" ok in demo', L('Play Again', true));
ok('B7 bare "Play Again" refused outside demo', !L('Play Again', false));
ok('B8 paid "$0.50" refused', !L('Play Again · $0.50', true));
ok('B9 paid "₹50" refused', !L('PLAY AGAIN · ₹50', true));

// ---- C. raw JSON welcome + border_state through the WS entry point ---------
const ME = 'me0000000001';
const welcome = { type: 'welcome', id: ME, name: 'Guest', x: 10, y: -20, version: 1,
  cfg: { world_half_size: 3000, wrap_world: false, tick_rate: 20, base_speed: 4, turn_rate: 3.5 } };
global.__vrOnWsMessage(JSON.stringify(welcome));
ok('C1 localId from JSON welcome', W.localId === ME);
ok('C2 nested snake_case world_half_size -> 3000', W.halfSize === 3000, W.halfSize);
ok('C3 nested base_speed/turn_rate applied', W.baseSpeed === 4 && W.turnRate === 3.5);
ok('C4 border reset on welcome', W.border.active === false && W.border.shrinkSpeed === 15);
global.__vrOnWsMessage(JSON.stringify({ type: 'border_state', half_size: 2400, target_half_size: 2000, speed: 50, map_half_size: 3000 }));
ok('C5 border_state activates border', W.border.active && W.border.half === 2400);
const st = bot.status();
ok('C6 status.arenaHalf = projected (2s lookahead) ~2300', Math.abs(st.arenaHalf - 2300) <= 2, st.arenaHalf);
ok('C7 status.border reported', st.border && st.border.target === 2000);

// ---- D. wsManager hook re-wrap ---------------------------------------------
let c1 = 0, c2 = 0;
const hookedWs = new global.WebSocket('wss://01tech-game-sa-0usd-03.tunlgrid.com/ws?token=abc&input_bin=1');
const mgr = {
  ws: hookedWs, inputSeq: 100,
  onFoodsAdd: () => { c1++; },
  onFoodsRemove: () => { throw new Error('client handler error'); },
  onWelcome: () => {},
  sendBinaryInput(dx, dy, boost) {
    const buf = new ArrayBuffer(11); const v = new DataView(buf); let o = 0;
    v.setUint8(o++, 73); let s = this.inputSeq++ >>> 0;
    while (s >= 128) { v.setUint8(o++, (s & 127) | 128); s >>>= 7; } v.setUint8(o++, s);
    v.setInt16(o, Math.round(dx * 32767), true); o += 2; v.setInt16(o, Math.round(dy * 32767), true); o += 2; v.setUint8(o++, boost ? 1 : 0);
    this.ws.send(buf.slice(0, o));
  },
};
global.wsManager = mgr;
attach();
ok('D1 handler wrapped', mgr.onFoodsAdd.__vrChain === true);
mgr.onFoodsAdd([{ id: 7, x: 1, y: 2, value: 1 }]);
ok('D2 client handler ran + FoodList fed', c1 === 1 && bot.FoodList.has(7));
mgr.onFoodsAdd = () => { c2++; }; // client reassigns during setup
attach();
ok('D3 reassigned handler re-wrapped', mgr.onFoodsAdd.__vrChain === true);
mgr.onFoodsAdd([{ id: 8, x: 3, y: 4, value: 1 }]);
ok('D4 new client handler ran, old not, FoodList fed', c2 === 1 && c1 === 1 && bot.FoodList.has(8));
const wrapperBefore = mgr.onFoodsAdd; attach();
ok('D5 no double-wrap on repeated attach', mgr.onFoodsAdd === wrapperBefore);
let threw = false;
try { mgr.onFoodsRemove([7]); } catch (e) { threw = e.message === 'client handler error'; }
ok('D6 client handler exception propagates', threw);
ok('D7 bot handler still ran (finally)', !bot.FoodList.has(7));
mgr.onWelcome({ id: ME, cfg: { worldHalfSize: 5000 } }); // client-normalized cfg, right after raw welcome
ok('D8 hook welcome does not clobber raw 3000 with 5000', W.halfSize === 3000, W.halfSize);
ok('D9 onBorderState hooked', mgr.onBorderState && mgr.onBorderState.__vrChain === true);
{
  const saved = { half: W.halfSize, base: W.baseSpeed, turn: W.turnRate, at: W.rawWelcomeAt };
  W.rawWelcomeAt = 0; // late load: no raw welcome seen
  mgr.onWelcome({ id: ME, cfg: { worldHalfSize: 5000, baseSpeed: 3, boostSpeed: 6, turnRate: 3, tickRate: 20 } });
  ok('D10 late load: client default cfg does not overwrite speeds/map', W.baseSpeed === saved.base && W.turnRate === saved.turn && W.halfSize === saved.half,
    [W.baseSpeed, W.turnRate, W.halfSize]);
  mgr.onWelcome({ id: ME, cfg: { worldHalfSize: 2500, baseSpeed: 140, turnRate: 6 } });
  ok('D11 late load: non-default values applied', W.halfSize === 2500 && W.baseSpeed === 140 && W.turnRate === 6);
  W.halfSize = saved.half; W.baseSpeed = saved.base; W.turnRate = saved.turn; W.rawWelcomeAt = Date.now();
}

// ---- E. input fallback goes through the client's counter -------------------
sentRaw.length = 0;
bodyText = '';
W.sawGameInput = false; W.lastGameInputAt = 0;
tick(); // LocalPlayer exists from welcome -> cmd -> client not driving -> fallback
ok('E1 fallback sent exactly one frame', sentRaw.length === 1, sentRaw.length);
const f = new Uint8Array(sentRaw[0] || new ArrayBuffer(1));
ok('E2 fallback used client seq (100)', f[0] === 73 && f[1] === 100, [...f]);
ok('E3 client counter advanced to 101', mgr.inputSeq === 101);
ok('E4 bot injection not mistaken for client input', W.sawGameInput === false);
mgr.sendBinaryInput(0, 1, false); // the client's own frame
ok('E5 client frame marks client driving', W.sawGameInput === true);
const n0 = sentRaw.length;
tick();
ok('E6 no bot frame while client is driving', sentRaw.length === n0);

// ---- F. ghost pruning --------------------------------------------------------
bot.EntityList.set('ghost0000001', { id: 'ghost0000001', name: 'ghost', x: 0, y: 0, angle: 0, foodHeld: 1, baseRadius: 8, headRadius: 8.3, isBoosting: false, path: [], updatedAt: Date.now() - 5000 });
bot.EntityList.set('live00000001', { id: 'live00000001', name: 'live', x: 900, y: 900, angle: 0, foodHeld: 1, baseRadius: 8, headRadius: 8.3, isBoosting: false, path: [], updatedAt: Date.now() });
bot.EntityList.get(ME).updatedAt = Date.now() - 10000; // local snake must never be pruned
tick();
ok('F1 stale ghost pruned', !bot.EntityList.has('ghost0000001'));
ok('F2 fresh snake kept', bot.EntityList.has('live00000001'));
ok('F3 local snake kept even if stale', bot.EntityList.has(ME));

// ---- G. death latch + requeue ----------------------------------------------
let clicksHidden = 0, clicksVisible = 0;
const hiddenSuccess = { innerText: 'Play Again', offsetParent: null, disabled: false, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }), dispatchEvent() {}, click() { clicksHidden++; } };
const visibleDeath = { innerText: 'PLAY AGAIN · FREE', offsetParent: {}, disabled: false, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 40 }), dispatchEvent() {}, click() { clicksVisible++; } };
buttons = [hiddenSuccess, visibleDeath];
bodyText = 'YOU DIED\nDIED - KILLED BY LUCKY YADAV\nPLAY AGAIN · FREE';
const before = bot.deathSummary().total;
for (let i = 0; i < 30 * 5; i++) tick(); // 5 death checks within ~ms -> 1 requeue (2.2s throttle)
ok('G1 one death logged across 5 checks', bot.deathSummary().total === before + 1, bot.deathSummary().total - before);
ok('G2 visible button clicked once', clicksVisible === 1, clicksVisible);
ok('G3 hidden success button never clicked', clicksHidden === 0);
global.__vrOnWsMessage(JSON.stringify({ ...welcome, id: 'me0000000002' })); // respawn re-arms latch
bodyText = 'YOU DIED\nDIED - KILLED BY SOMEONE';
for (let i = 0; i < 30; i++) tick();
ok('G4 next death logged after respawn', bot.deathSummary().total === before + 2, bot.deathSummary().total - before);
visibleDeath.innerText = 'PLAY AGAIN · $0.50';
clicksVisible = 0;
global.__vrOnWsMessage(JSON.stringify({ ...welcome, id: 'me0000000003' }));
bodyText = 'YOU DIED';
// bypass the 2.2s requeue throttle by waiting it out
const until = Date.now() + 2300; while (Date.now() < until) { /* spin */ }
for (let i = 0; i < 30; i++) tick();
ok('G5 paid replay never clicked', clicksVisible === 0, clicksVisible);

// ---- H. phantom / ghost entities -------------------------------------------
bodyText = '';
const ME2 = 'me0000000009';
global.__vrOnWsMessage(JSON.stringify({ ...welcome, id: ME2 }));
attach();
mgr.onUpdate = mgr.onUpdate || (() => {});
attach();
mgr.onUpdate({ id: 'unknown00001', angle: 1.2, isBoosting: false }); // angle-only, untracked
ok('H1 angle-only hook update does not create phantom', !bot.EntityList.has('unknown00001'));
// V7 binary TAILS_DIFF: one UPDATE (kind 2) without position for an untracked id
{
  const id = 'unknown00002';
  const buf = new ArrayBuffer(1 + 3 + 2 + 12 + 1 + 2 + 1); const v = new DataView(buf); let o = 0;
  v.setUint8(o++, 1); v.setUint8(o++, 5); v.setUint8(o++, 6); v.setUint8(o++, 7); // op, seq, time, tick
  v.setUint16(o, 1, true); o += 2;
  for (let i = 0; i < 12; i++) v.setUint8(o++, id.charCodeAt(i));
  v.setUint8(o++, 2); v.setUint16(o, 16384, true); o += 2; v.setUint8(o++, 0);
  global.__vrOnWsMessage(buf);
  ok('H2 V7 angle-only update does not create phantom', !bot.EntityList.has(id));
}
global.__vrOnWsMessage(JSON.stringify({ type: 'update', id: 'unknown00003', angle: 2 }));
ok('H3 JSON angle-only update does not create phantom', !bot.EntityList.has('unknown00003'));
// gameSnakes mirror: client map is authoritative for membership
const mk = (id, x, y) => ({ id, name: id, x, y, angle: 0, foodHeld: 3, baseRadius: 8, headRadius: 8.3, isBoosting: false });
global.gameSnakes = new Map([[ME2, mk(ME2, 10, -20)], ['real00000001', mk('real00000001', 300, 300)]]);
bot.EntityList.set('leftview0001', { ...mk('leftview0001', 50, 50), path: [], updatedAt: Date.now() }); // fresh, but client dropped it
tick();
ok('H4 entry absent from gameSnakes removed', !bot.EntityList.has('leftview0001'));
ok('H5 client snakes present', bot.EntityList.has('real00000001') && bot.EntityList.has(ME2));
ok('H6 EntityList size == gameSnakes size', bot.EntityList.size === global.gameSnakes.size, [bot.EntityList.size, global.gameSnakes.size]);

// ---- I. stake gate: active play only in zero-stake demo arenas ---------------
{
  const G = P.stakeGate;
  ok('I1 demo + 0usd host + fee 0 -> allowed', G(true, 0, 'wss://01tech-game-sa-0usd-03.tunlgrid.com/ws?t=1') === '');
  ok('I2 not demo -> paused', G(false, 0, 'wss://01tech-game-sa-0usd-03.tunlgrid.com/ws') !== '');
  ok('I3 entry fee > 0 -> paused', G(true, 0.5, 'wss://01tech-game-sa-0usd-03.tunlgrid.com/ws') !== '');
  ok('I4 paid host -> paused', G(true, null, 'wss://01tech-game-sa-1usd-02.tunlgrid.com/ws') !== '');
  ok('I5 "10usd" is not zero-stake', G(true, null, 'wss://01tech-game-sa-10usd-02.tunlgrid.com/ws') !== '');
  ok('I6 NaN fee -> paused', G(true, NaN, '') !== '');
  ok('I7 no socket yet -> allowed (nothing to steer)', G(true, null, '') === '');

  // Through tick(): a paid socket stops steering and fallback sends.
  global.gameSnakes = undefined;
  W.sawGameInput = false; W.lastGameInputAt = 0;
  const paid = new global.WebSocket('wss://01tech-game-sa-1usd-02.tunlgrid.com/ws?token=abc');
  const zero = mgr.ws;
  mgr.ws = paid;
  sentRaw.length = 0;
  W.desiredValid = true;
  tick();
  ok('I8 paid arena: desiredValid cleared', W.desiredValid === false);
  ok('I9 paid arena: no frame sent', sentRaw.length === 0, sentRaw.length);
  ok('I10 paid arena: status reports gate', /zero-stake/.test(bot.status().gate || ''), bot.status().gate);
  mgr.ws = zero;
  global.__vrOnWsMessage(JSON.stringify({ type: 'economics_info', entry_fee: 0.5, pellet_price: 3 }));
  tick();
  ok('I11 entry fee from economics_info pauses', /entry fee/.test(bot.status().gate || '') && W.desiredValid === false, bot.status().gate);
  global.__vrOnWsMessage(JSON.stringify({ type: 'economics_info', entry_fee: 0, pellet_price: 3 }));
  tick();
  ok('I12 zero fee + zero-stake host resumes', bot.status().gate === null && W.desiredValid === true, bot.status().gate);
}

// ---- J. spawn hold: the new snake's heading on client frames until the bot's first command ----
{
  const SH = P.spawnHeadingOf;
  ok('J1 initial_state angle wins', SH(100, 0, 1.25) === 1.25);
  ok('J2 no angle: toward the centre', near(SH(-1123.667, -723.667, null), Math.atan2(723.667, 1123.667)));
  ok('J3 no usable position: none', SH(0, 0, undefined) === null && SH(NaN, 5, null) === null);

  const decode = (buf) => {
    const u8 = new Uint8Array(buf); let o = 1;
    while (u8[o++] & 128);
    const dv = new DataView(buf);
    return { dx: dv.getInt16(o, true), dy: dv.getInt16(o + 2, true), boost: dv.getUint8(o + 4) };
  };
  // The client aims at its pointer: here straight down (90°), boosting.
  const clientFrame = () => { const n0 = sentRaw.length; mgr.sendBinaryInput(0, 1, true); return decode(sentRaw[n0]); };
  const dirDeg = (f) => ((Math.atan2(f.dy, f.dx) * 180 / Math.PI) + 360) % 360;
  const untouched = (f) => f.dx === 0 && f.dy === 32767 && f.boost === 1;
  const zeroWs = mgr.ws;
  global.gameSnakes = undefined;
  bodyText = '';

  // Live cap-20261218-034032 c0: spawned at (-1123.7, -723.7) facing 32.8°.
  const ME3 = 'me0000000010';
  W.desiredValid = true; // left over from the previous life
  global.__vrOnWsMessage(JSON.stringify({ ...welcome, id: ME3, x: -1123.667, y: -723.667 }));
  ok('J4 welcome drops the previous life\'s command', W.desiredValid === false);
  const held0 = W.heldFrames;
  let f = clientFrame();
  ok('J5 frame before the first tick holds the spawn heading', Math.abs(dirDeg(f) - 32.78) < 0.05 && f.boost === 0, [dirDeg(f), f.boost]);
  ok('J6 held frame counted', W.heldFrames === held0 + 1, W.heldFrames - held0);
  global.__vrOnWsMessage(JSON.stringify({ type: 'initial_state', tick: 1, foods: [],
    snakes: [{ id: ME3, x: -1123.667, y: -723.667, angle: 0.6, food_held: 10 }] }));
  f = clientFrame();
  ok('J7 initial_state angle replaces the centre estimate', Math.abs(dirDeg(f) - 0.6 * 180 / Math.PI) < 0.05, dirDeg(f));

  W.sawGameInput = true; W.lastGameInputAt = Date.now(); // client driving: no fallback frame
  tick();
  ok('J8 first command ends the hold', W.desiredValid === true && W.spawnHeading === null);
  f = clientFrame();
  ok('J9 frames then carry the bot\'s command', f.dx === Math.round(W.desiredDx * 32767) && f.dy === Math.round(W.desiredDy * 32767), [f, W.desiredDx, W.desiredDy]);

  // Live cap-20261218-010454 c1: resumed reconnect, same id, facing 258.7°.
  global.__vrOnWsMessage(JSON.stringify({ ...welcome, id: ME3, x: 376.333, y: 1026.333 }));
  global.__vrOnWsMessage(JSON.stringify({ type: 'reconnect_info', grace_seconds: 45, resumed: true }));
  const passed0 = W.passedFrames;
  f = clientFrame();
  ok('J10 resumed: heading unknown until initial_state, frame passes', untouched(f) && W.passedFrames === passed0 + 1, [f, W.passedFrames - passed0]);
  global.__vrOnWsMessage(JSON.stringify({ type: 'initial_state', tick: 2, foods: [],
    snakes: [{ id: ME3, x: 376.333, y: 1026.333, angle: 258.7 * Math.PI / 180, food_held: 40 }] }));
  f = clientFrame();
  ok('J11 resumed: initial_state angle held', Math.abs(dirDeg(f) - 258.7) < 0.05, dirDeg(f));

  // Paid arena: never steer, not even the hold.
  mgr.ws = new global.WebSocket('wss://01tech-game-sa-1usd-02.tunlgrid.com/ws?token=abc');
  global.__vrOnWsMessage(JSON.stringify({ ...welcome, id: 'me0000000011', x: -1123.667, y: -723.667 }));
  const held1 = W.heldFrames;
  f = clientFrame();
  ok('J12 paid arena: frame untouched, nothing held', untouched(f) && W.heldFrames === held1, [f, W.heldFrames - held1]);
  mgr.ws = zeroWs;

  // Death ends the hold; frames to a dead snake are not counted as passed.
  global.__vrOnWsMessage(JSON.stringify({ ...welcome, id: 'me0000000012', x: -1123.667, y: -723.667 }));
  bodyText = 'YOU DIED\nDIED - KILLED BY SOMEONE';
  for (let i = 0; i < bot.cfg.tickHz; i++) tick();
  const passed1 = W.passedFrames;
  f = clientFrame();
  ok('J13 death clears the hold', W.spawnHeading === null && untouched(f) && W.passedFrames === passed1, [W.spawnHeading, f]);
  bodyText = '';

  bot.cfg.spawnHold = false;
  global.__vrOnWsMessage(JSON.stringify({ ...welcome, id: 'me0000000013', x: -1123.667, y: -723.667 }));
  f = clientFrame();
  ok('J14 spawnHold off: client frame untouched', untouched(f), f);
  bot.cfg.spawnHold = true;
  ok('J15 status reports the counters', bot.status().heldFrames === W.heldFrames && bot.status().passedFrames === W.passedFrames);
}

console.log(fail === 0 ? '\nALL PASS' : `\n${fail} FAILED`);
process.exit(fail === 0 ? 0 : 1);
