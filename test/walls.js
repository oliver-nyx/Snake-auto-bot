// Offline checks for the wall handling of big snakes (4.3.2): recovery room at
// the end of a path, the turn-reversal cost, and closed-loop corner replays
// seeded from the live corner death (life 2 of the 2026-12-18 4.3.1 survival
// run: food 3,561, border half 1,365.35, RTT ~135 ms, head straight into the
// top-left corner after remains), driven through the real built IIFE.
const fs = require('fs');
const path = require('path');
const BOT = process.argv[2] || path.join(__dirname, '..', 'dist', 'bot-iife.js');

global.setInterval = () => 0;
global.window = global;
const el = () => ({ style: {}, appendChild() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }), dispatchEvent() {} });
global.document = { body: { innerText: '', appendChild() {} }, documentElement: el(), getElementById() { return null; }, createElement() { return { ...el(), textContent: '' }; }, contains() { return true; }, querySelectorAll() { return []; } };
global.localStorage = { m: new Map(), getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }, setItem(k, v) { this.m.set(k, String(v)); }, removeItem(k) { this.m.delete(k); } };
global.location = { search: '?demo=true', hostname: 'x' };
global.PointerEvent = class {}; global.MouseEvent = class {};
class FakeWS {} FakeWS.OPEN = 1; global.WebSocket = FakeWS;
(0, eval)(fs.readFileSync(BOT, 'utf8'));
const bot = global.__vrBot, X = bot.pure, C = bot.cfg;

let fail = 0;
const ok = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === undefined ? '' : '   got: ' + JSON.stringify(extra))); if (!cond) fail++; };
const near = (a, b, eps) => Math.abs(a - b) <= eps;

// Live size fit (scripts/latency-sim.js): baseRadius from food.
const radiusOf = (food) => 1.97204 * Math.pow(food + 244, 0.345);
const HALF = 1365.35;
const snake = (x, y, a, food) => {
  const r = radiusOf(food);
  return { id: 'me', name: 'me', x, y, angle: a, foodHeld: food, baseRadius: r, headRadius: r * 1.04, isBoosting: false,
    path: [{ x: x - 200 * Math.cos(a), y: y - 200 * Math.sin(a) }, { x, y }] };
};
const paramsOf = (me, over = {}) => Object.assign(bot.plannerParams(me, 135, true, HALF, 0, null), over);

ok('G0 defaults: recovery on, 20 u trap = a hit, reversing a turn costs 3',
  C.wallRecovery === true && C.trapFullU === 20 && C.turnReverseW === 3);

// ---- recoveryGap ----------------------------------------------------------------------
{
  const me = snake(0, 0, 0, 3561);
  const P = paramsOf(me);
  const R = P.baseSpeed / P.turnCruise;
  ok('G1 giant turning radius: 138.516 / table rate at r 33.9 ≈ 66 u', near(R, 66.3, 1.5), { R, r: me.baseRadius, w: P.turnCruise });
  // Within 2R + borderHard of a wall the half circles are traced (else the 2R bound, G5).
  // The server turns, then moves: a traced circle reaches half a step short of R.
  const reach = (Pp) => Pp.baseSpeed / Pp.turnCruise - Pp.baseSpeed * Pp.dt / 2;
  // Straight at the east wall, 150 u of gap: either half circle reaches ~R further east.
  const g0 = 150, x = HALF - g0 - P.myRadius;
  const g = X.recoveryGap(x, 0, 0, HALF, P);
  ok('G2 head-on: room left = gap − (R − step/2)', near(g, g0 - reach(P), 1), { g, expect: g0 - reach(P) });
  // Into the top-left corner at 45°, equal gaps: the better half circle needs ~1.71 R on one wall.
  const c = HALF - g0 - P.myRadius;
  const gc = X.recoveryGap(-c, c, 0.75 * Math.PI, HALF, P);
  ok('G3 corner: room left = gap − (1 + √½)·R', near(gc, g0 - (1 + Math.SQRT1_2) * R, 4), { gc, expect: g0 - (1 + Math.SQRT1_2) * R });
  // Along the east wall heading north, 60 u of gap: turning away never comes closer.
  const gp = X.recoveryGap(HALF - 60 - P.myRadius, 0, Math.PI / 2, HALF, P);
  ok('G4 parallel to a wall: room stays the gap', near(gp, 60, 1e-9), gp);
  // Far from every wall: the 2R lower bound, above the hard margin.
  const gf = X.recoveryGap(0, 0, 1, HALF, P);
  ok('G5 open field: lower bound gap − 2R, clear of the hard margin', near(gf, HALF - P.myRadius - 2 * R, 1e-9) && gf > P.borderHard, gf);
  // A 20-food snake (r 13.5, law rate 5.56 rad/s) turns 2.7× tighter: head-on at 70 u.
  const small = snake(0, 0, 0, 20), Ps = paramsOf(small);
  const Rs = Ps.baseSpeed / Ps.turnCruise;
  const gs = X.recoveryGap(HALF - 70 - Ps.myRadius, 0, 0, HALF, Ps);
  ok('G6 small snake: radius ≈ 25 u, head-on room ≈ gap − (R − step/2)', near(Rs, 24.9, 0.5) && near(gs, 70 - reach(Ps), 1), { Rs, gs });
}

// ---- blindHeading and the turn-reversal cost --------------------------------------------
{
  const me = snake(0, 0, 0, 100);
  const P = paramsOf(me);
  const nBlind = Math.ceil(P.blind / P.dt - 1e-9);
  const aB = X.blindHeading(0, Math.PI / 2, P.baseSpeed, P);
  ok('G7 blind heading: turns toward the held command at the cruise limit', near(aB, Math.min(Math.PI / 2, nBlind * P.turnCruise * P.dt), 1e-9), { aB, nBlind });
  // Mid-turn to the left (command 2.6 rad left of the heading), remains 250 u to the right.
  const foods = [];
  for (let i = 0; i < 10; i++) foods.push({ id: i, x: 250 * Math.cos(-1.2) + (i % 3) * 5, y: 250 * Math.sin(-1.2) + i * 3, value: 3 });
  const side = (reverseW) => {
    const P2 = paramsOf(me, { reverseW });
    const pl = X.planMove({ me, myLen: 300, enemies: [], foods, halves: new Float64Array(P2.steps).fill(HALF), prevCmd: 2.6, prevBoost: false, prevGoal: null,
      golden: null, boostAllowed: false, escapeBoostAllowed: false, escape: false, collect: null }, P2);
    return X.normAngle(pl.heading - X.blindHeading(0, 2.6, P2.baseSpeed, P2));
  };
  const free = side(0), held = side(3);
  ok('G8 reverse cost 0: the turn reverses toward food on the other side', free < -0.3, free);
  ok('G9 reverse cost 3: the turn under way is kept', held > -0.3, held);
}

// ---- trap penalty: a clear horizon that ends without a way out --------------------------
{
  // Giant 300 u from both walls of the top-left corner, heading into it: the
  // straight path is clear for the horizon but ends with no room for a half circle.
  const me = snake(-(HALF - 300), HALF - 300, 0.75 * Math.PI, 3561);
  const P = paramsOf(me);
  const tr = new Float64Array(P.steps * 2);
  X.simulateHead(me.x, me.y, me.angle, me.angle, P.baseSpeed, me.angle, P.baseSpeed, P, tr);
  const sc = X.scoreTrajectory(tr, [], new Float64Array(P.steps).fill(HALF), P);
  const n = P.steps, ex = tr[2 * n - 2], ey = tr[2 * n - 1];
  const room = X.recoveryGap(ex, ey, Math.atan2(ey - tr[2 * n - 3], ex - tr[2 * n - 4]), HALF, P);
  ok('G14 straight into the corner: no hit within the horizon, no way out at its end', sc.hitT === Infinity && room < P.borderHard, { hitT: sc.hitT, room });
  const plan = (over) => {
    const P2 = paramsOf(me, over);
    return X.planMove({ me, myLen: 4600, enemies: [], foods: [], halves: new Float64Array(P2.steps).fill(HALF), prevCmd: me.angle, prevBoost: false, prevGoal: null,
      golden: null, boostAllowed: false, escapeBoostAllowed: false, escape: false, collect: null }, P2);
  };
  const on = plan({}), off = plan({ recovery: false });
  ok('G15 recovery on: the chosen path has a way out', on.trap === 0 && !on.unsafe, { trap: on.trap, heading: on.heading });
  ok('G16 recovery off: trap not computed', off.trap === 0);
  // The same state with 700 u of value-6 remains along the diagonal into the corner:
  // the trapped straight path eats far more, and still loses.
  const trail = [];
  for (let d = 15, k = 0; d < 700; d += 5, k++) trail.push({ id: k, x: -(HALF - 20) + d * Math.SQRT1_2, y: (HALF - 20) - d * Math.SQRT1_2, value: 6 });
  const P3 = paramsOf(me);
  const fed = X.planMove({ me, myLen: 4600, enemies: [], foods: trail, halves: new Float64Array(P3.steps).fill(HALF), prevCmd: me.angle, prevBoost: false, prevGoal: null,
    golden: null, boostAllowed: false, escapeBoostAllowed: false, escape: false, collect: null }, P3);
  ok('G17 dense remains into the corner: the chosen path still has a way out', fed.trap === 0 && !fed.unsafe, { trap: fed.trap, eaten: fed.eaten });
}

// ---- closed-loop corner replays ----------------------------------------------------------
// Truth: the bot's own turn table, commands applied `up` s after sending (the
// planner's blind window assumes the same delay). Remains: a trail running out of
// a corner, as left by a snake that died there. No enemies.
function cornerRun({ food, up, x, y, a, foods }, over = {}) {
  const saved = { ...C };
  Object.assign(C, { collectEnabled: false, aggression: 0, boostClearance: 1e9 }, over);
  try {
    const r = radiusOf(food), DT = 0.05, rttMs = Math.max(20, (up - 0.1) * 1000);
    let minGap = Infinity, prevCmd = null, prevGoal = null;
    const sent = [], hist = [];
    for (let t = 0; t < 12; t += DT) {
      let cmd = a;
      for (const c of sent) if (c.t + up <= t) cmd = c.a;
      const d = X.normAngle(cmd - a), m = X.maxTurnRate(r, false, true) * DT;
      a += Math.max(-m, Math.min(m, d));
      x += Math.cos(a) * 138.516 * DT; y += Math.sin(a) * 138.516 * DT;
      const gap = HALF - Math.max(Math.abs(x), Math.abs(y)) - r * 1.04;
      minGap = Math.min(minGap, gap);
      if (gap < 0) return { dead: true, minGap };
      const me = { id: 'me', x, y, angle: a, foodHeld: food, baseRadius: r, headRadius: r * 1.04, isBoosting: false,
        path: [{ x: x - Math.cos(a) * 200, y: y - Math.sin(a) * 200 }, { x, y }] };
      const P = bot.plannerParams(me, rttMs, true, HALF, 0, null);
      const plan = X.planMove({ me, myLen: 4600, enemies: [], foods, halves: new Float64Array(P.steps).fill(HALF), prevCmd, prevBoost: false, prevGoal,
        golden: null, blindCmds: X.blindCommands(hist.map((h) => ({ t: h.t * 1000, a: h.a, boost: false })), t * 1000, P, a, false),
        boostAllowed: false, escapeBoostAllowed: false, escape: false, collect: null }, P);
      prevCmd = plan.heading; prevGoal = plan.goal;
      hist.push({ t, a: plan.heading }); sent.push({ t, a: plan.heading });
    }
    return { dead: false, minGap };
  } finally { Object.assign(C, saved); }
}
// The live death's state (food 3,561 at (-883, 949) heading 135°, delay 0.235 s)
// with trails of 4 densities along the diagonal.
const liveCase = (sp, value) => {
  const foods = [];
  for (let d = 0, k = 0; d < 700; d += sp, k++) foods.push({ id: k, x: -1345 + d * Math.SQRT1_2 + (k % 2) * 6, y: 1345 - d * Math.SQRT1_2, value });
  return { food: 3561, up: 0.235, x: -883, y: 949, a: 0.75 * Math.PI, foods };
};
// Random cases: any corner, 3,561 or 14,000 food, start 360–710 u from the
// corner within ±26° of its diagonal, heading at it ±14°, delay 0.1–0.35 s,
// trails of value 3 or 6 every 4–12 u.
function randomCases(n) {
  let s = 777;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const out = [];
  for (let k = 0; k < n; k++) {
    const sx = rnd() < 0.5 ? -1 : 1, sy = rnd() < 0.5 ? -1 : 1;
    const food = rnd() < 0.5 ? 3561 : 14000, up = 0.1 + rnd() * 0.25;
    const dist = 300 + rnd() * 350, off = (rnd() - 0.5) * 0.9;
    const cx = sx * HALF, cy = sy * HALF, inA = Math.atan2(-sy, -sx) + off;
    const x = cx + Math.cos(inA) * (dist + 60), y = cy + Math.sin(inA) * (dist + 60);
    const a = Math.atan2(cy - y, cx - x) + (rnd() - 0.5) * 0.5;
    const sp = 4 + rnd() * 8, value = rnd() < 0.5 ? 3 : 6, ta = Math.atan2(-sy, -sx) + (rnd() - 0.5) * 0.6;
    const foods = [];
    for (let d = 15, j = 0; d < 700; d += sp, j++) foods.push({ id: j, x: cx * 0.985 + Math.cos(ta) * d + (j % 2) * 6, y: cy * 0.985 + Math.sin(ta) * d, value });
    out.push({ food, up, x, y, a, foods });
  }
  return out;
}
{
  const live = [[8, 3], [5, 3], [8, 6], [4, 6]].map(([sp, v]) => cornerRun(liveCase(sp, v)));
  ok(`G18 live corner state, 4 trails: no wall death (smallest gap ${Math.min(...live.map((c) => c.minGap)).toFixed(0)} u)`, live.every((c) => !c.dead), live);
  // 4.3.1 on the same 40 random cases: 6 deaths (this file's generator, seed 777).
  const runs = randomCases(40).map((c) => cornerRun(c));
  const dead = runs.filter((c) => c.dead).length;
  const gaps = runs.map((c) => c.minGap).sort((p, q) => p - q);
  ok(`G19 40 random corner cases: at most 1 wall death (got ${dead}; smallest-gap p10 ${gaps[4].toFixed(0)} u)`, dead <= 1, dead);
}

// ---- past the margin: real contact (4.3.3) ------------------------------------------------
ok('G20 defaults: margin crossings ranked by real contact, contact at a centre gap of 8 u',
  C.wallDeathTier === true && C.wallKillGap === 8);
{
  // a giant straight at the right wall from 120 u: crosses the margin, then the centre rule
  const me = snake(HALF - 120, 0, 0, 4541);
  const P = paramsOf(me), traj = new Float64Array(P.steps * 2);
  X.simulateHead(me.x, me.y, me.angle, 0, P.baseSpeed, 0, P.baseSpeed, P, traj, null);
  const halves = new Float64Array(P.steps).fill(HALF);
  const on = X.scoreTrajectory(traj, [], halves, P, null);
  const off = X.scoreTrajectory(traj, [], halves, { ...P, wallTier: false }, null);
  const tMargin = (120 - P.myRadius - P.borderHard) / P.baseSpeed, tDead = (120 - P.wallKillGap) / P.baseSpeed;
  ok('G21 straight at the wall: margin hit, then contact where the head centre meets the rule; off: margin hit only',
    near(on.hitT, Math.ceil(tMargin / P.dt) * P.dt, 1e-9) && near(on.deadT, Math.ceil(tDead / P.dt) * P.dt, 1e-9)
      && off.hitT === on.hitT && off.deadT === undefined && !off.marginOnly, { on, off, tMargin, tDead });
  const along = snake(HALF - 120, 0, Math.PI / 2, 4541);
  X.simulateHead(along.x, along.y, along.angle, along.angle, P.baseSpeed, along.angle, P.baseSpeed, P, traj, null);
  const par = X.scoreTrajectory(traj, [], halves, { ...P, borderHard: 100 }, null);
  ok('G22 along the wall inside the margin: margin hit without contact (marginOnly)', par.hitT !== Infinity && par.deadT === undefined && par.marginOnly, par);
}
// Live corner death (2026-12-18 survival run 3, life 3): the bot's own trace 2.2 s
// before it hit the bottom-left corner. Food 4,541 (head radius 43.6), border half
// 1,298.667, RTT 157 ms, Moni Mendez (42 food) 160 u to the north, heading west.
// Every path hit within the horizon; the latest hit was a margin crossing on the
// diagonal into the corner. Replayed closed loop (other snakes from the trace;
// starts 3.0, 2.6, 2.4, 2.2, 2.1 s out × delays 0.2, 0.257, 0.32 s), 4.3.2 died
// in 10 of 15, 4.3.3 in none; from 2.0 s out both die, as does every fixed heading.
{
  const HALF3 = 1298.667, headR = 43.6, baseR = headR / 1.04;
  const me = { id: 'me', name: 'me', x: -1052.87, y: -1106.14, angle: 3.0174, foodHeld: 4541, baseRadius: baseR, headRadius: headR, isBoosting: false, exact: true,
    path: [{ x: -1052.87 - 400 * Math.cos(3.0174), y: -1106.14 - 400 * Math.sin(3.0174) }, { x: -1052.87, y: -1106.14 }] };
  const moni = { id: 'Moni Mendez', name: 'Moni Mendez', x: -1047.4, y: -945.8, angle: 2.53, foodHeld: 42, baseRadius: 13.9, headRadius: 14.456, isBoosting: false, exact: true,
    path: [[-988, -903], [-990, -910], [-995, -923], [-1000, -936], [-1003, -941], [-1012, -952], [-1018, -955], [-1025, -957], [-1032, -956], [-1044, -950]].map(([x, y]) => ({ x, y })) };
  const sent = [[-0.748, 2.75], [-0.699, -2.55], [-0.644, -2.55], [-0.581, 1.77], [-0.55, 1.77], [-0.497, 1.77], [-0.452, 2.55], [-0.395, 1.77],
    [-0.344, -2.95], [-0.289, -2.36], [-0.238, -2.36], [-0.182, -2.36], [-0.145, -2.16], [-0.098, -2.16], [-0.041, -2.36]];
  const plan = (over) => {
    const saved = { ...C };
    Object.assign(C, { collectEnabled: false, aggression: 0, boostClearance: 1e9 }, over);
    try {
      const P = bot.plannerParams(me, 157, true, HALF3, 0, null);
      return X.planMove({ me, myLen: 5800, enemies: [moni], foods: [], halves: new Float64Array(P.steps).fill(HALF3), recoverHalf: HALF3,
        prevCmd: -2.36, prevBoost: false, prevGoal: null, golden: null,
        blindCmds: X.blindCommands(sent.map(([t, a]) => ({ t: t * 1000, a, boost: false })), 0, P, me.angle, false),
        boostAllowed: false, escapeBoostAllowed: false, escape: false, collect: null }, P);
    } finally { Object.assign(C, saved); }
  };
  const deg = (a) => Math.round(a * 180 / Math.PI);
  const on = plan({}), off = plan({ wallDeathTier: false });
  ok(`G23 live corner, 2.2 s out: 4.3.2 rule takes the diagonal into the corner (${deg(off.heading)}°), 4.3.3 turns out north (${deg(on.heading)}°)`,
    Math.abs(X.normAngle(off.heading + 0.75 * Math.PI)) < 0.3 && on.heading > 0 && on.heading < 2.2, { on: deg(on.heading), off: deg(off.heading) });
}

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
