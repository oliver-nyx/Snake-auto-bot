// Arena size and snake count: the planner's reach cut and goal cap, collect timing
// on arenas larger than live, margins on smaller ones. Through the built IIFE.
const fs = require('fs');
const path = require('path');
const BOT = process.argv[2] || path.join(__dirname, '..', 'dist', 'bot-iife.js');

const realSetInterval = global.setInterval;
global.setInterval = () => 0;
global.window = global;
const el = () => ({ style: {}, appendChild() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }), dispatchEvent() {} });
global.document = {
  body: { innerText: '', appendChild() {} }, documentElement: el(),
  getElementById() { return null; }, createElement() { return { ...el(), textContent: '' }; },
  contains() { return true; }, querySelectorAll() { return []; },
};
global.localStorage = { m: new Map(), getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }, setItem(k, v) { this.m.set(k, String(v)); }, removeItem(k) { this.m.delete(k); } };
global.location = { search: '?demo=true', hostname: 'play.01tech.viperroyale.com' };
global.PointerEvent = class {};
global.MouseEvent = class {};
class FakeWS {}
FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
global.WebSocket = FakeWS;
(0, eval)(fs.readFileSync(BOT, 'utf8'));
global.setInterval = realSetInterval;

const bot = global.__vrBot, X = bot.pure, C = bot.cfg;
let fail = 0;
const ok = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === undefined ? '' : '   got: ' + JSON.stringify(extra))); if (!cond) fail++; };

let seed = 1;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const snake = (id, x, y, angle, food, pts, boost = false, r = 13.2) => ({
  id, name: id, x, y, angle, foodHeld: food, baseRadius: r, headRadius: r * 1.04,
  isBoosting: boost, path: pts.map(([px, py]) => ({ x: px, y: py })), updatedAt: Date.now(),
});
// A snake whose body trails `n` vertices 20 u apart behind (x, y), bending at random.
const trailing = (id, x, y, n, spread) => {
  let a = rnd() * 6.283, px = x, py = y;
  const pts = [];
  for (let k = 0; k < n; k++) { pts.unshift([px, py]); a += (rnd() - 0.5) * spread; px -= Math.cos(a) * 20; py -= Math.sin(a) * 20; }
  return snake(id, x, y, rnd() * 6.283, 20 + Math.floor(rnd() * 300), pts, rnd() < 0.3, 10 + rnd() * 30);
};
const crowd = (n, box, verts) => Array.from({ length: n }, (_, i) => {
  let x = (rnd() * 2 - 1) * box, y = (rnd() * 2 - 1) * box;
  if (Math.hypot(x, y) < 80) x += 160;
  return trailing('e' + i, x, y, verts, 0.4);
});

// ---- the reach cut drops only snakes that cannot change a path's score ------------------
{
  let paths = 0, same = 0, dropped = 0, firstDiff = null;
  for (let scene = 0; scene < 60; scene++) {
    const half = 400 + rnd() * 6000;
    const me = snake('me', (rnd() * 2 - 1) * half * 0.7, (rnd() * 2 - 1) * half * 0.7, rnd() * 6.283, 50 + rnd() * 3000, [], rnd() < 0.3, 13 + rnd() * 30);
    me.path = [{ x: me.x - Math.cos(me.angle) * 80, y: me.y - Math.sin(me.angle) * 80 }];
    const P = bot.plannerParams(me, 50 + rnd() * 700, rnd() < 0.5, half);
    const enemies = Array.from({ length: 40 }, (_, i) => {
      const d = 50 + rnd() * 1800, b = rnd() * 6.283;
      return trailing('s' + i, me.x + Math.cos(b) * d, me.y + Math.sin(b) * d, 2 + Math.floor(rnd() * 60), 0.6);
    });
    const obs = enemies.map((e) => X.buildObstacle(e, me.headRadius, P));
    const prevBoost = rnd() < 0.3, prevSpeed = prevBoost ? P.boostSpeed : P.baseSpeed;
    const hist = Array.from({ length: 12 }, (_, i) => ({ t: 10000 - 1000 + i * 80, a: me.angle + (rnd() - 0.5) * 2, boost: rnd() < 0.3 }));
    const blind = X.blindCommands(hist, 10000, P, me.angle, prevBoost);
    const near = X.obstaclesInReach(obs, me.x, me.y, X.pathReach(P, prevSpeed, blind), P);
    dropped += obs.length - near.length;
    const halves = new Float64Array(P.steps).fill(half);
    const sAll = X.startMargins(me, obs, half, P), sNear = X.startMargins(me, near, half, P);
    const traj = new Float64Array(P.steps * 2);
    for (let k = 0; k < 24; k++) {
      const boost = k >= 16;
      X.simulateHead(me.x, me.y, me.angle, me.angle, prevSpeed, (k / 16) * 6.283, boost ? P.boostSpeed : P.baseSpeed, P, traj, blind);
      const a = X.scoreTrajectory(traj, obs, halves, P, sAll), b = X.scoreTrajectory(traj, near, halves, P, sNear);
      paths++;
      if (JSON.stringify(a) === JSON.stringify(b)) same++;
      else if (!firstDiff) firstDiff = { scene, k, a, b };
    }
  }
  ok(`S1 reach cut: identical scores on ${paths} paths in 60 random scenes (${dropped} of 2400 snakes dropped)`, same === paths && dropped > 300, firstDiff);
}
{
  // the cut keeps a far head that can boost across our path inside the horizon
  const me = snake('me', 0, 0, 0, 50, [[-60, 0]]);
  const P = bot.plannerParams(me, 300, false, 3000);
  const reach = X.pathReach(P, P.baseSpeed, null);
  const T = P.steps * P.dt;
  const far = X.buildObstacle(snake('f', 0, reach + P.boostSpeed * T * 0.9, -Math.PI / 2, 40, [[0, reach + P.boostSpeed * T * 0.9 + 60]]), me.headRadius, P);
  const gone = X.buildObstacle(snake('g', 0, reach + P.boostSpeed * T + 200, -Math.PI / 2, 40, [[0, reach + P.boostSpeed * T + 260]]), me.headRadius, P);
  const near = X.obstaclesInReach([far, gone], 0, 0, reach, P);
  ok('S2 reach cut keeps a head that can reach a path by boosting, drops one that cannot', near.length === 1 && near[0] === far, near.map((o) => o.id));
}
{
  const me = snake('me', 0, 0, 0, 50, [[-60, 0]]);
  const P = bot.plannerParams(me, 300, false, 3000);
  const obs = crowd(300, 2500, 6).map((e) => X.buildObstacle(e, me.headRadius, P));
  let worst = 0;
  for (let i = 0; i < 200; i++) {
    const tx = (rnd() * 2 - 1) * 2500, ty = (rnd() * 2 - 1) * 2500;
    const naive = Math.min(...obs.map((o) => X.rivalEta([o], tx, ty, P)));
    worst = Math.max(worst, Math.abs(X.rivalEta(obs, tx, ty, P) - naive));
  }
  ok('S3 rivalEta with the distance bound equals the minimum over every snake (200 points, 300 snakes)', worst === 0, worst);
  const few = obs.slice(0, 10);
  const capped = X.nearestObstacles(obs, 0, 0, 256);
  const d = (o) => Math.hypot(o.hx, o.hy);
  const cutoff = Math.max(...capped.map(d));
  ok('S4 goal cap: all snakes up to the cap; past it the nearest heads',
    X.nearestObstacles(few, 0, 0, 256) === few && capped.length === 256 && obs.filter((o) => d(o) < cutoff).length <= 256
    && capped.every((o) => obs.includes(o)), { n: capped.length, cutoff });
  ok('S5 default cap 256', C.goalObstacleMax === 256);
}

// ---- planner time against snake count -----------------------------------------------
{
  const me = snake('me', 0, 0, 0, 500, [[-60, 0]], false, 24);
  const P = bot.plannerParams(me, 300, false, 4000);
  const foods = Array.from({ length: 600 }, (_, i) => ({ id: i, x: (rnd() * 2 - 1) * 900, y: (rnd() * 2 - 1) * 900, value: i % 5 ? 1 : 3 }));
  const time = (n) => {
    const S = { me, myLen: 600, enemies: crowd(n, 1500, 40), foods, halves: new Float64Array(P.steps).fill(4000), prevCmd: 0, prevBoost: false, prevGoal: null, golden: null, boostAllowed: true, escapeBoostAllowed: true };
    for (let i = 0; i < 3; i++) X.planMove(S, P);
    const t0 = process.hrtime.bigint();
    let r;
    for (let i = 0; i < 10; i++) r = X.planMove(S, P);
    return { ms: Number(process.hrtime.bigint() - t0) / 1e7, r };
  };
  const a = time(1600);
  console.log(`      planMove: ${a.ms.toFixed(1)} ms/tick with 1,600 snakes × 40 vertices in a 3,000 u square (${a.r.nearObstacles} in reach), 600 pellets`);
  ok('S6 1,600 snakes plan within one 50 ms tick, paths scored against the ones in reach only', a.ms < 50 && a.r.obstacles === 1600 && a.r.nearObstacles < 1600, a.ms);
}

// ---- arena size: margins, calm goal, escape ---------------------------------------------
{
  const me = snake('me', 0, 0, 0, 50, [[-60, 0]]);
  const live = [1224.9, 1298.7, 1365.4].map((h) => bot.plannerParams(me, 300, false, h, 0, 'countdown'));
  ok('A1 live arenas (half 1224.9–1365.4): borderSoft 220, calm points 500 u, as before',
    live.every((P) => P.borderSoft === C.borderSoft && P.calmDist === 500), live.map((P) => [P.borderSoft, P.calmDist]));
  const small = bot.plannerParams(me, 300, false, 400, 0, 'countdown');
  ok('A2 half 400: soft margin 0.4 × half (160), calm points 240 u, still inside it', small.borderSoft === 160 && small.calmDist === 240, [small.borderSoft, small.calmDist]);
  ok('A3 escape ends at escapeDoneGap, or 0.6 × half in a small arena',
    X.escapeContinues(500, 5, C, 1300) && !X.escapeContinues(C.escapeDoneGap, 5, C, 1300)
    && !X.escapeContinues(400, 5, C, 600) && X.escapeContinues(300, 5, C, 600) && X.escapeContinues(500, 5, C));
}

// ---- collect on arenas larger than live -----------------------------------------------------
{
  const v = 138.516;
  const reach = C.collectReachSec * v;
  ok('C1 stage lead 10 s for every live wall distance (≤ 1365.4 u)', [0, 500, 1108, 1365.4].every((g) => X.collectStageLead(g, v, C) === C.collectStageLeadSec));
  const lead3000 = X.collectStageLead(3000, v, C);
  ok('C2 wall 3,000 u away: stage starts early enough to cruise within reach first, a quarter spare',
    Math.abs(lead3000 - 1.25 * (3000 - reach) / v) < 1e-9 && lead3000 > 17, lead3000);
  const c = { phase: 'countdown', since: 0 };
  ok('C3 15 s left: countdown near a live wall, stage with the wall 3,000 u away; no distance given: as before',
    X.collectPlanMode(c, 15000, C, 1000, v) === 'countdown' && X.collectPlanMode(c, 15000, C, 3000, v) === 'stage' && X.collectPlanMode(c, 15000, C) === 'countdown'
    && X.collectPlanMode(c, 20000, C) === 'stage');
  ok('C4 time left per phase', X.collectLeftSec({ phase: 'countdown', since: 0 }, 12000, C) === 18 && X.collectLeftSec({ phase: 'window', since: 0 }, 5000, C) === 10
    && X.collectLeftSec({ phase: 'pending', since: 0 }, 5000, C) === C.collectCountdownSec && X.collectLeftSec({ phase: 'none', since: 0 }, 0, C) === null);
  ok('C5 boost only when cruise is too slow: window 15 s left, wall 1,000 u: no; 2,000 u: yes',
    !X.collectNeedsBoost('window', 1000, 15, v, C) && X.collectNeedsBoost('window', 2000, 15, v, C));
  ok('C6 stage, 10 s left: wall 2,000 u: no; 2,500 u: yes; countdown or no collect: never',
    !X.collectNeedsBoost('stage', 2000, 10, v, C) && X.collectNeedsBoost('stage', 2500, 10, v, C)
    && !X.collectNeedsBoost('countdown', 9000, 5, v, C) && !X.collectNeedsBoost(null, 9000, null, v, C));
  ok('C7 a live window opening at most 1,108 u from the wall does not boost before 10 s are left',
    !X.collectNeedsBoost('window', reach, 10.1, v, C) && X.collectNeedsBoost('window', reach, 9.9, v, C));
  // planMove: the exit goal asks for a boost when cruise is too slow, and boosts
  const me = snake('me', 0, 0, 0, 600, [[-80, 0]], false, 20);
  const P = bot.plannerParams(me, 300, false, 3000, 0, 'window');
  const S = { me, myLen: 600, enemies: [], foods: [], halves: new Float64Array(P.steps).fill(3000), prevCmd: 0, prevBoost: false, prevGoal: null,
    golden: null, boostAllowed: true, escapeBoostAllowed: true, collect: 'window', collectFar: true };
  const far = X.planMove(S, P), near = X.planMove({ ...S, collectFar: false }, P);
  ok('C8 exit far away: the goal wants a boost and the plan boosts; not when cruise suffices',
    far.goal.kind === 'exit' && far.goal.wantBoost && far.boost && !near.goal.wantBoost && !near.boost, { far: [far.goal.kind, far.goal.wantBoost, far.boost], near: [near.goal.wantBoost, near.boost] });
}

console.log(fail ? `${fail} FAILED` : 'ALL PASS');
process.exitCode = fail ? 1 : 0;
