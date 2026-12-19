// Offline checks for v4.3: exact heads from legacy 'T' frames, collect (cash-out)
// and input pacing, driven through the real built IIFE.
// Captures in live-out/captures (local only) add frame-by-frame checks when present.
const fs = require('fs');
const path = require('path');
const BOT = process.argv[2] || path.join(__dirname, '..', 'dist', 'bot-iife.js');
const Wire = require('../scripts/lib/legacy-wire');
const { readCapture, frameBytes } = require('../scripts/lib/capture');

// ---- stubs (as test/v34.js) ------------------------------------------------------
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

const bot = global.__vrBot, W = bot.world, X = bot.pure, C = bot.cfg;
const tick = intervals.find((i) => Math.abs(i.ms - 1000 / C.tickHz) < 1).fn;
let fail = 0;
const ok = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === undefined ? '' : '   got: ' + JSON.stringify(extra))); if (!cond) fail++; };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

class Wr {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 255); return this; }
  u16(v) { const d = Buffer.alloc(2); d.writeUInt16LE(v); this.b.push(...d); return this; }
  f32(v) { const d = Buffer.alloc(4); d.writeFloatLE(v); this.b.push(...d); return this; }
  varint(v) { do { let b = v % 128; v = Math.floor(v / 128); if (v > 0) b |= 128; this.b.push(b); } while (v > 0); return this; }
  str(s, enc = 'latin1') { const d = Buffer.from(s, enc); this.u8(d.length); this.b.push(...d); return this; }
  bytes() { return new Uint8Array(this.b); }
}
const U16 = (a) => ((Math.round((a / (2 * Math.PI)) * 65536) % 65536) + 65536) % 65536;
const angOf = (u) => (u / 65536) * 2 * Math.PI;
const f32 = (v) => Math.fround(v);
const header = (tick, n) => new Wr().u8(84).u8(4).varint(tick).varint(1000 + tick * 50).varint(tick).varint(n);
const sameEntries = (a, b) => a.length === b.length && a.every((e, i) => {
  const o = b[i];
  for (const k of ['kind', 'id', 'angle', 'x', 'y', 'food', 'flags', 'countdown', 'cashoutWindow', 'baseRadius', 'name']) {
    if (e[k] !== undefined && e[k] !== o[k]) return false;
  }
  return e.kind !== 2 || !!e.boost === !!o.boost;
});

// ---- A. 'T' parser = scripts/lib/legacy-wire.js ---------------------------------
{
  const w = header(987654, 5);
  w.u8(1).str('abc123').u16(U16(1.0)).f32(100.5).f32(-200.25).varint(300).u8(7).u8(6).u8(9).u8(3).f32(15.5)
    .varint(2).f32(90).f32(-190).f32(100.5).f32(-200.25).str('Ünï', 'utf8');
  w.u8(2).str('abc123').u16(U16(1.5)).u8(3).f32(101).f32(-199);
  w.u8(2).str('zz').u16(U16(3.0)).u8(0);
  w.u8(4).str('zz').u16(U16(0.5)).f32(5).f32(6).varint(12).u8(0).f32(13.2);
  w.u8(3).str('gone');
  const u8 = w.bytes();
  const a = X.parseLegacyTails(u8), b = Wire.decodeTails(u8);
  ok('A1 header and exact', a && a.tick === 987654 && a.exact && a.entries.length === 5, a && { tick: a.tick, exact: a.exact, n: a.entries.length });
  ok('A2 entries equal legacy-wire decodeTails', a && sameEntries(a.entries, b.entries));
  ok('A3 countdown / window bytes kept', a.entries[0].countdown === 9 && a.entries[0].cashoutWindow === 3, a.entries[0]);
  ok('A4 truncated frame not exact', X.parseLegacyTails(u8.subarray(0, u8.length - 3)).exact === false);
  ok('A5 other opcode → null', X.parseLegacyTails(new Uint8Array([70, 6, 1])) === null);
}

// ---- B. exact heads: the server motion rule ------------------------------------------
{
  const cfg = { tickRate: 20, baseSpeed: 138.516, boostSpeed: 271.796 };
  const tracks = new Map();
  X.applyTailsFrame(tracks, X.parseLegacyTails(header(100, 1).u8(1).str('e1').u16(U16(0)).f32(10).f32(-20).varint(40).u8(1).u8(0).f32(14)
    .varint(0).str('n').bytes()), cfg, 0);
  // truth: turn first, then move at that tick's speed along the new heading
  let tx = f32(10), ty = f32(-20);
  for (let k = 101; k <= 140; k++) {
    const a = angOf(U16(Math.min(k - 100, 12) * 0.15));
    const boost = k >= 120 && k < 131;
    const fr = header(k, 1).u8(2).str('e1').u16(U16(Math.min(k - 100, 12) * 0.15)).u8(boost ? 1 : 0).bytes();
    X.applyTailsFrame(tracks, X.parseLegacyTails(fr), cfg, k);
    const v = (boost ? cfg.boostSpeed : cfg.baseSpeed) / 20;
    tx += Math.cos(a) * v; ty += Math.sin(a) * v;
  }
  const t = tracks.get('e1');
  ok('B1 integrated head = rule over 40 ticks (turns, boost)', near(t.x, tx, 1e-6) && near(t.y, ty, 1e-6) && t.anchored, { got: [t.x, t.y], want: [tx, ty] });
  // one tick never sent: two steps, heading interpolated
  const a0 = t.a;
  X.applyTailsFrame(tracks, X.parseLegacyTails(header(142, 1).u8(2).str('e1').u16(U16(2.4)).u8(0).bytes()), cfg, 142);
  const a2 = angOf(U16(2.4)), am = a0 + X.normAngle(a2 - a0) / 2, v = cfg.baseSpeed / 20;
  ok('B2 skipped tick: interpolated heading for the missing step',
    near(t.x, tx + Math.cos(am) * v + Math.cos(a2) * v, 1e-6) && near(t.y, ty + Math.sin(am) * v + Math.sin(a2) * v, 1e-6));
  X.applyTailsFrame(tracks, X.parseLegacyTails(header(150, 1).u8(2).str('e1').u16(U16(2.4)).u8(0).bytes()), cfg, 150);
  ok('B3 gap over 5 ticks: no longer anchored', !t.anchored);
  ok('B4 exactView refuses an unanchored track', X.exactView({ id: 'e1' }, t, 150, 1000) === null);
  X.applyTailsFrame(tracks, X.parseLegacyTails(header(151, 1).u8(4).str('e1').u16(U16(1)).f32(5).f32(6).varint(41).u8(4).u8(12).f32(14.1).bytes()), cfg, 151);
  ok('B5 sync re-anchors (position, food, cash-out window byte)', t.anchored && t.x === 5 && t.y === 6 && t.food === 41 && t.window === 12, t);
  X.applyTailsFrame(tracks, X.parseLegacyTails(header(152, 2).u8(2).str('me').u16(U16(0.3)).u8(2).f32(77).f32(88).u8(2).str('ghost').u16(0).u8(0).bytes()), cfg, 152);
  ok('B6 update for a snake never spawned is ignored', !tracks.has('me') && !tracks.has('ghost'));
  X.applyTailsFrame(tracks, X.parseLegacyTails(header(153, 1).u8(3).str('e1').bytes()), cfg, 153);
  ok('B7 clear drops the track', !tracks.has('e1'));
  X.applyTailsFrame(tracks, X.parseLegacyTails(header(160, 1).u8(4).str('e2').u16(U16(1)).f32(300).f32(-200).varint(148).u8(0).f32(11.5).bytes()), cfg, 160);
  X.applyTailsFrame(tracks, X.parseLegacyTails(header(161, 1).u8(4).str('e2').u16(0).f32(0).f32(0).varint(0).u8(0).f32(11.5).bytes()), cfg, 161);
  ok('B9 all-zero sync (sent the tick before a clear) drops the track, no jump to (0, 0)', !tracks.has('e2'));
  const view = X.exactView({ id: 's', x: 0, y: 0, angle: 0, path: [{ x: -5, y: 0 }], foodHeld: 9 }, { anchored: true, at: 1000, x: 3, y: 4, a: 1, boost: true }, 1500, 1000);
  ok('B8 exactView: server head, client body and food', view.x === 3 && view.y === 4 && view.angle === 1 && view.isBoosting && view.exact && view.path.length === 1 && view.foodHeld === 9);
}

// ---- C. captures: parser and tracker on live frames (skipped without captures) -----------
{
  const dir = path.join(__dirname, '..', 'live-out', 'captures');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl.gz')) : [];
  if (!files.length) {
    console.log('SKIP  C  no captures in live-out/captures');
  } else {
    let frames = 0, same = 0, removals = 0;
    // Misses at each sync, split by whether the interval since the track's last
    // anchor holds a tick label the server never sent (its heading is unknown).
    const clean = [], unsent = [];
    for (const f of files) {
      const { records } = readCapture(path.join(dir, f));
      const byConn = new Map();
      for (const r of records) {
        if (!r.b || r.d !== 'r' || !Number.isInteger(r.c)) continue;
        const u8 = frameBytes(r);
        if (u8[0] !== 84) continue;
        frames++;
        const a = X.parseLegacyTails(u8), b = Wire.decodeTails(u8);
        if (a && b && a.exact === b.exact && sameEntries(a.entries, b.entries)) same++;
        let st = byConn.get(r.c);
        if (!st) { st = { tracks: new Map(), seen: new Set(), anchorTick: new Map(), cfg: { tickRate: 20, baseSpeed: 138.516, boostSpeed: 271.796 } }; byConn.set(r.c, st); }
        st.seen.add(a.tick);
        // miss at each sync: the track one tick before, moved one step on the sync's heading
        for (const e of a.entries) {
          if (e.kind !== 4) continue;
          if (X.isRemovalSync(e)) { removals++; continue; }
          const t = st.tracks.get(e.id);
          if (!t || !t.anchored || a.tick - t.tick !== 1) continue;
          const m = (boost) => { const v = (boost ? st.cfg.boostSpeed : st.cfg.baseSpeed) / 20; return Math.hypot(t.x + Math.cos(e.angle) * v - e.x, t.y + Math.sin(e.angle) * v - e.y); };
          const a0 = st.anchorTick.get(e.id);
          let gap = false;
          for (let k = a0 + 1; k < a.tick && !gap; k++) gap = !st.seen.has(k);
          (gap ? unsent : clean).push(Math.min(m(t.boost), m(!t.boost)));
        }
        for (const e of a.entries) if (e.kind === 1 || e.kind === 4) st.anchorTick.set(e.id, a.tick);
        X.applyTailsFrame(st.tracks, a, st.cfg, r.t);
      }
    }
    const qq = (arr, p) => arr[Math.floor(p * (arr.length - 1))];
    clean.sort((p, q) => p - q); unsent.sort((p, q) => p - q);
    const maxMiss = Math.max(clean.length ? clean[clean.length - 1] : 0, unsent.length ? unsent[unsent.length - 1] : 0);
    ok(`C1 parser = legacy-wire on every captured 'T' frame (${same}/${frames})`, frames > 0 && same === frames);
    // 2026-12-18 13:55 capture: 36 of 8,047 such intervals missed by one whole step
    // (6.93 / 13.59 u) or one step on a heading a tick off (1.9 / 3.0 u); cause unknown.
    ok(`C2 tracker lands on the next sync (no unsent tick): n ${clean.length}, p50 ${qq(clean, 0.5).toFixed(4)} u, p99 ${qq(clean, 0.99).toFixed(4)} u`,
      clean.length > 100 && qq(clean, 0.5) < 0.01 && qq(clean, 0.99) < 0.05);
    // 2026-12-18 17:02 capture, c0 tick 13843368: 14.1 u on a clean interval
    // (boosting, turning 13°/tick; cause unknown), the one miss over one step.
    ok(`C3 every sync miss within two boost steps (27.18 u): max ${maxMiss.toFixed(3)} u, over one step ${clean.concat(unsent).filter((m) => m > 271.796 / 20 + 0.1).length}; intervals with an unsent tick: n ${unsent.length}${unsent.length ? `, p50 ${qq(unsent, 0.5).toFixed(3)} u` : ''}; all-zero syncs skipped ${removals}`,
      maxMiss <= 2 * 271.796 / 20);
  }
}

// ---- D. collect state, events, geometry (pure) ----------------------------------------
{
  let c = X.newCollectState();
  ok('D1 no request below minimum + margin', !X.shouldRequestCollect(c, 514, 500, 0, C) && X.shouldRequestCollect(c, 515, 500, 0, C));
  c = X.collectReduce(c, { type: 'request' }, 1000);
  ok('D2 request → pending, counted', c.phase === 'pending' && c.attempts === 1);
  ok('D3 pending plans as countdown', X.collectPlanMode(c, 1000, C) === 'countdown');
  ok('D4 no second request while pending', !X.shouldRequestCollect(c, 600, 500, 1500, C));
  const timedOut = X.collectReduce(c, { type: 'tick' }, 1000 + 3001);
  ok('D5 pending with no response for 3 s → none, retry after 3 s', timedOut.phase === 'none' && !X.shouldRequestCollect(timedOut, 600, 500, 4001 + 2999, C) && X.shouldRequestCollect(timedOut, 600, 500, 4001 + 3000, C));
  c = X.collectReduce(c, { type: 'response', success: true }, 2000);
  ok('D6 success response → countdown', c.phase === 'countdown' && c.since === 2000);
  ok('D7 countdown → stage for its last 10 s', X.collectPlanMode(c, 2000 + 19900, C) === 'countdown' && X.collectPlanMode(c, 2000 + 20000, C) === 'stage');
  c = X.collectReduce(c, { type: 'window' }, 32000);
  ok('D8 window open → exit planning', c.phase === 'window' && X.collectPlanMode(c, 32000, C) === 'window');
  const won = X.collectReduce(c, { type: 'success', amount: 1572.5 }, 35000);
  ok('D9 success counted with amount', won.phase === 'success' && won.wins === 1 && won.amount === 1572.5);
  ok('D10 a later death does not undo the win', X.collectReduce(won, { type: 'death' }, 36000).phase === 'success');
  const lost = X.collectReduce(c, { type: 'death' }, 33000);
  ok('D11 death in the window: lost collect', lost.phase === 'none' && lost.lost === 1);
  const exp = X.collectReduce(c, { type: 'expired' }, 47000);
  ok('D12 expired → none, counted, retry later', exp.phase === 'none' && exp.expires === 1 && exp.retryAt === 50000);
  const can = X.collectReduce(X.collectReduce(X.newCollectState(), { type: 'request' }, 0), { type: 'cancelled', reason: 'food_below_minimum' }, 10);
  ok('D13 cancelled keeps the reason', can.phase === 'none' && can.cancels === 1 && can.lastReason === 'food_below_minimum');
  const ref = X.collectReduce(X.collectReduce(X.newCollectState(), { type: 'request' }, 0), { type: 'response', success: false, reason: 'not_enough_food' }, 10);
  ok('D14 refused → none, failure counted', ref.phase === 'none' && ref.failures === 1 && ref.lastReason === 'not_enough_food');
  ok('D15 new life resets the phase, keeps counters', (() => { const n = X.collectReduce(won, { type: 'newLife' }, 40000); return n.phase === 'none' && n.wins === 1; })());
  ok('D16 events: ours vs another snake\'s success', X.collectEventOf({ type: 'cashout_success', snake_id: 'me' }, 'me').type === 'success'
    && X.collectEventOf({ type: 'cashout_success', snake_id: 'other' }, 'me') === null);
  ok('D17 events: response with min food', (() => { const e = X.collectEventOf({ type: 'cashout_response', success: true, cashout_min_food: 600 }, 'me'); return e.success && e.minFood === 600; })());
  ok('D18 events: window, cancelled, expired', X.collectEventOf({ type: 'cashout_window_open' }).type === 'window'
    && X.collectEventOf({ type: 'cashout_cancelled', reason: 'r' }).reason === 'r' && X.collectEventOf({ type: 'cashout_expired' }).type === 'expired');
  const p1 = X.nearestEdgePoint(900, -200, 1300, 350), p2 = X.nearestEdgePoint(-100, -1000, 1300, -120);
  ok('D19 nearest edge point (inside / beyond the wall)', p1.x === 950 && p1.y === -200 && p2.x === -100 && p2.y === -1420, { p1, p2 });
}

// ---- E. planner: exit window, countdown, stall margin ------------------------------------
const meAt = (x, y, a, food = 520) => ({ id: 'me', name: 'me', x, y, angle: a, foodHeld: food, baseRadius: 20, headRadius: 20.8, isBoosting: false, path: [{ x: x - 300 * Math.cos(a), y: y - 300 * Math.sin(a) }, { x, y }] });
const plan = (me, collect, foods = [], over = {}) => {
  const P = Object.assign(bot.plannerParams(me, 50, false, 1300, 0, collect), over);
  return X.planMove({ me, myLen: 300, enemies: [], foods, halves: new Float64Array(P.steps).fill(1300), prevCmd: me.angle, prevBoost: false, prevGoal: null,
    golden: null, boostAllowed: false, escapeBoostAllowed: false, escape: false, collect }, P);
};
{
  const me = meAt(1100, 50, 0);
  const pw = plan(me, 'window');
  ok('E1 exit window: heads through the wall, not a hit', pw.goal.kind === 'exit' && pw.exitT !== undefined && !pw.unsafe && Math.abs(pw.heading) < 0.6, pw);
  const pc = plan(me, 'countdown');
  ok('E2 countdown: the wall is still a wall', pc.exitT === undefined && Math.abs(pc.heading) > 1.0, { heading: pc.heading, exitT: pc.exitT });
  // reach = 8 s × 138.516 = 1108.1 u: a live-size arena is in reach from 200 u off centre…
  const reach = C.collectReachSec * 138.516;
  const ps = plan(meAt(0, 200, Math.PI / 2), 'stage');
  ok('E3 stage: wall within reach → no stage goal', ps.goal.kind !== 'stage' && ps.exitT === undefined, ps.goal);
  // …a 2500 u arena is not: the goal is the nearest wall, 0.8·reach inside it
  const pf = plan(meAt(0, 200, Math.PI / 2), 'stage', [], { half0: 2500 });
  ok('E3b stage: wall out of reach → goal 0.8·reach inside it', pf.goal.kind === 'stage' && pf.goal.x === 0 && near(pf.goal.y, 2500 - 0.8 * reach, 1e-9), pf.goal);
  const Pc = bot.plannerParams(me, 50, false, 1300, 0, 'countdown');
  ok('E4 collecting: no cut-offs, more clearance and risk weight', Pc.aggression === 0 && Pc.pad === C.safetyPad + C.collectPadExtra && Pc.riskW === C.collectRiskMul);
  const P0 = bot.plannerParams(me, 50, false, 1300, 0, null);
  // straight east, last step at x = 1100: 1.5 s held at 138.5 u/s ends 13.7 u past the wall's inner face
  const traj = new Float64Array([1000, 0, 1100, 0]);
  const ex = X.stallBorderExcess(traj, 2, 138.516, 1300, { ...P0, myRadius: 13.7 });
  ok('E5 stall excess: held command ends inside the hard margin', near(ex, 40 - (1300 - (1100 + 138.516 * 1.5) - 13.7), 1e-9), ex);
  ok('E6 stall excess: parallel to the wall is 0', X.stallBorderExcess(new Float64Array([1000, -100, 1000, 0]), 2, 138.516, 1300, { ...P0, myRadius: 13.7 }) === 0);
  // food 160 u from the wall straight ahead: with the stall term the command turns off the wall sooner
  const foods = [];
  for (let i = 0; i < 12; i++) foods.push({ id: i, x: 1120 + (i % 3) * 6, y: (i - 6) * 4, value: 3 });
  const meS = meAt(820, 0, 0, 100);
  const on = plan(meS, null, foods), off = plan(meS, null, foods, { stallW: 0 });
  const exOf = (p) => { const P = bot.plannerParams(meS, 50, false, 1300, 0, null); const tr = new Float64Array(P.steps * 2);
    X.simulateHead(meS.x, meS.y, meS.angle, meS.angle, P.baseSpeed, p.heading, P.baseSpeed, P, tr); return X.stallBorderExcess(tr, P.steps, P.baseSpeed, 1300, P); };
  ok('E7 stall term lowers the chosen command\'s border excess', exOf(on) < exOf(off) || exOf(off) === 0, { on: exOf(on), off: exOf(off) });

  // calm goal (collectCalm): away from an oncoming head, inside the wall, off by default
  const en = { id: 'e', name: 'e', x: 300, y: 30, angle: Math.PI, foodHeld: 200, baseRadius: 15, headRadius: 15.6, isBoosting: false, path: [{ x: 700, y: 30 }, { x: 300, y: 30 }] };
  const planE = (me, collect, calm, prevGoal = null) => {
    const P = Object.assign(bot.plannerParams(me, 50, false, 1300, 0, collect), { calm });
    return X.planMove({ me, myLen: 300, enemies: [en], foods: [], halves: new Float64Array(P.steps).fill(1300), prevCmd: me.angle, prevBoost: false, prevGoal,
      golden: null, boostAllowed: false, escapeBoostAllowed: false, escape: false, collect }, P);
  };
  const m0 = meAt(0, 0, 0);
  const pcalm = planE(m0, 'countdown', true);
  ok('E8 calm: goal away from the oncoming head, 500 u out', pcalm.goal.kind === 'calm' && pcalm.goal.x < 0 && near(Math.hypot(pcalm.goal.x, pcalm.goal.y), 500, 1e-6), pcalm.goal);
  ok('E9 calm on by default; off → countdown keeps the normal goals', C.collectCalm === true && planE(m0, 'countdown', false).goal.kind !== 'calm');
  const pw2 = planE(meAt(1000, 0, 0), 'countdown', true);
  ok('E10 calm: goal at least borderSoft inside the wall', pw2.goal.kind === 'calm' && 1300 - Math.max(Math.abs(pw2.goal.x), Math.abs(pw2.goal.y)) >= C.borderSoft - 1e-9, pw2.goal);
  ok('E11 calm: not used outside a collect', planE(m0, null, true).goal.kind !== 'calm');
  ok('E12 calm: the window still exits', planE(meAt(1100, 50, 0), 'window', true).goal.kind === 'exit');
}

// ---- F. live wiring through tick(): gate, collect messages, win, requeue, input pacing -----
{
  const ZERO = 'wss://01tech-game-sa-0usd-03.tunlgrid.com/ws?token=t&input_bin=1';
  const PAID = 'wss://01tech-game-sa-5usd-03.tunlgrid.com/ws?token=t&input_bin=1';
  let cashouts = 0, clientInputs = 0;
  const hooked = new global.WebSocket(ZERO); // through the bot's early hook: send() is patched
  const wsm = {
    ws: hooked,
    sendCashout() { cashouts++; },
    sendBinaryInput(dx, dy, boost) {
      clientInputs++;
      const b = new Uint8Array([73, clientInputs & 127, 0, 0, 0, 0, boost ? 1 : 0]);
      hooked.send(b.buffer);
    },
  };
  global.wsManager = wsm;
  const json = (o) => window.__vrOnWsMessage(JSON.stringify(o));
  json({ type: 'welcome', id: 'me', x: 0, y: 0, cfg: { world_half_size: 3000, tick_rate: 20 } });
  json({ type: 'border_state', half_size: 1300, target_half_size: 1300, speed: 0, map_half_size: 3000 });
  json({ type: 'cashout_rule', cashout_min_food: 500, cashout_multiple: 50 });
  const putMe = (food) => {
    bot.EntityList.set('me', Object.assign(bot.EntityList.get('me') || {}, meAt(0, 0, 0, food), { updatedAt: Date.now(), movedAt: Date.now() }));
  };
  putMe(520);
  W.entryFee = null;
  tick();
  ok('F1 no collect before economics_info reports the fee', cashouts === 0 && W.collect.phase === 'none', W.collect);
  json({ type: 'economics_info', entry_fee: 0 });
  wsm.ws = { url: PAID, readyState: 1 };
  putMe(520); tick();
  ok('F2 no collect (no play at all) in a non-zero-stake arena', cashouts === 0 && bot.state.gate === 'not a zero-stake arena', bot.state.gate);
  wsm.ws = hooked;
  putMe(514); tick();
  ok('F3 below minimum + margin: no collect', cashouts === 0);
  putMe(520); tick();
  ok('F4 at the threshold: one collect request through the client sender', cashouts === 1 && W.collect.phase === 'pending', W.collect);
  putMe(520); tick();
  ok('F5 no repeat while pending', cashouts === 1);
  json({ type: 'cashout_response', success: true, cashout_min_food: 500 });
  putMe(520); tick();
  ok('F6 countdown: survival planning (no cut-offs, no goal boost)', W.collect.phase === 'countdown' && bot.status().collect.leftSec > 29 && !bot.state.cmdBoost, bot.status().collect);
  json({ type: 'cashout_window_open' });
  putMe(520); tick();
  ok('F7 window: goal is the exit', W.collect.phase === 'window' && bot.state.goal.kind === 'exit', bot.state.goal && bot.state.goal.kind);
  json({ type: 'cashout_success', snake_id: 'other', amount: 9 });
  ok('F8 another snake\'s success is not ours', W.collect.phase === 'window');
  json({ type: 'cashout_success', snake_id: 'me', amount: 1550 });
  let clicked = 0;
  buttons = [{ innerText: 'Play Again', offsetParent: {}, disabled: false, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), dispatchEvent() {}, click() { clicked++; } }];
  bodyText = 'C O L L E C T E D';
  for (let i = 0; i < C.tickHz; i++) tick(); // checkDeath runs once per second of ticks
  const ss = bot.sessionStats();
  ok('F9 win logged once as a round, not a death', ss.wins === 1 && ss.collected === 1550 && bot.deaths().length === 0, ss);
  ok('F10 requeue through the free Play Again button', clicked === 1, clicked);
  bodyText = ''; buttons = [];
  json({ type: 'welcome', id: 'me2', x: 100, y: 100, cfg: { world_half_size: 3000 } });
  ok('F11 next life starts with no collect phase, win kept', W.collect.phase === 'none' && W.collect.wins === 1);

  // input pacing: the client's frame went out long ago → one through its sender; not again within the interval
  json({ type: 'economics_info', entry_fee: 0 });
  bot.EntityList.set('me2', Object.assign(meAt(0, 0, 0, 30), { id: 'me2', updatedAt: Date.now(), movedAt: Date.now() }));
  W.lastWireInputAt = 0; W.sawGameInput = true; W.lastGameInputAt = Date.now();
  const before = clientInputs;
  tick();
  ok('F12 stale wire → one frame through the client sender', clientInputs === before + 1 && Date.now() - W.lastWireInputAt < 20, { sent: clientInputs - before });
  tick();
  ok('F13 within the interval → none', clientInputs === before + 1, { sent: clientInputs - before });
  ok('F14 the frame carried the bot\'s command (hijack rewrite)', (() => {
    const last = sentRaw[sentRaw.length - 1];
    const u = new Uint8Array(last);
    const dv = new DataView(u.buffer);
    const dx = dv.getInt16(2, true) / 32767, dy = dv.getInt16(4, true) / 32767;
    return near(dx, W.desiredDx, 1e-4) && near(dy, W.desiredDy, 1e-4);
  })());
}

console.log(fail ? `${fail} FAILED` : 'ALL PASS');
process.exit(fail ? 1 : 0);
