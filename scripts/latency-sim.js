// Closed-loop check of the planner under live-measured latency (offline).
// Truth runs at 20 Hz with moving enemies, trailing bodies and food; the bot
// sees snapshots VIEW s old and its commands land UP s after sending (live:
// UP+VIEW ≈ 0.7 s at RTT ≈ 0.6 s). Variants: old (blind RTT/2+0.05, latest
// command only), blindOnly, histOnly, new (blind RTT+0.1, replayed history).
// Physics as measured live (docs/PROTOCOL.md): size from food, turn limit by
// size and boost; PHYS=cfg turns every snake at the welcome turn_rate instead.
// SPAWN=ring: every life starts as live ring spawns do, 180 u inside a random
// wall facing the centre, with FRESH new snakes beside it on the same ring;
// half the enemies that die respawn on the ring. Variant noEscape is `new`
// with the spawn escape forced off (it is off by default; ESC_START=300 turns it on).
// usage: node scripts/latency-sim.js [seeds=12] [simSeconds=120]
// env:   RTT UP VIEW (seconds), VARIANTS=old,new,noEscape, BOT=dist/bot-iife.js,
//        PHYS=law|cfg, ME_FOOD (our food at each spawn, default 50),
//        SPAWN=centre|ring, FRESH (default 4), ESC_START (overrides cfg.escapeStartGap),
//        ESC_W (overrides cfg.escapeProgressW),
//        ATTACK (per-tick chance an enemy within 300 u swerves at us, default 0.01)
const fs = require('fs');
const path = require('path');
const BOT = process.env.BOT || path.join(__dirname, '..', 'dist', 'bot-iife.js');
const SEEDS = +(process.argv[2] || 12);
const SIM_SEC = +(process.argv[3] || 120);

global.setInterval = () => 0;
global.window = global;
const el = () => ({ style: {}, appendChild() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }), dispatchEvent() {} });
global.document = { body: { innerText: '', appendChild() {} }, documentElement: el(), getElementById() { return null; }, createElement() { return { ...el(), textContent: '' }; }, contains() { return true; }, querySelectorAll() { return []; } };
global.localStorage = { m: new Map(), getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }, setItem(k, v) { this.m.set(k, String(v)); }, removeItem(k) { this.m.delete(k); } };
global.location = { search: '?demo=true', hostname: 'x' };
global.PointerEvent = class {}; global.MouseEvent = class {};
class FakeWS {} FakeWS.OPEN = 1; global.WebSocket = FakeWS;
(0, eval)(fs.readFileSync(BOT, 'utf8'));
const bot = global.__vrBot, X = bot.pure;

const RTT = +(process.env.RTT || 0.6), UP = +(process.env.UP || 0.3), VIEW = +(process.env.VIEW || 0.4), DT = 0.05, HALF = 1300;
const V = 138.516, VB = 271.796, TURN = 6.09;
const PHYS = process.env.PHYS || 'law', ME_FOOD = +(process.env.ME_FOOD || 50);
const SPAWN = process.env.SPAWN || 'centre', FRESH = +(process.env.FRESH || 4), RING_GAP = 180;
const ATTACK = +(process.env.ATTACK || 0.01); // per tick, chance an enemy within 300 u swerves at us
if (process.env.ESC_START) bot.cfg.escapeStartGap = +process.env.ESC_START;
if (process.env.ESC_W) bot.cfg.escapeProgressW = +process.env.ESC_W;
// Fits to the live captures: baseRadius vs food (max error 0.19 u over food 10–776)
// and the maximum turn rate (cruise line, boost factor).
const radiusOf = (food) => 1.97204 * Math.pow(Math.max(0, food) + 244, 0.345);
const turnOf = (r, boost) => (PHYS === 'cfg' ? TURN : (7.4661 - 0.14146 * r) * (boost ? 0.8502 : 1));

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const norm = X.normAngle;

function makeSnake(id, rnd, len, food) {
  const x = (rnd() * 2 - 1) * HALF * 0.8, y = (rnd() * 2 - 1) * HALF * 0.8, a = rnd() * 6.283 - 3.1416;
  return { id, x, y, a, cmd: a, boost: false, len, food, r: radiusOf(food), trail: [{ x, y }], aiT: 0 };
}
const makeEnemy = (id, rnd) => { const len = 120 + rnd() * 400; return makeSnake(id, rnd, len, Math.round(len / 3)); };
// A point `gap` inside wall `side` (0..3), `along` the wall, facing the centre.
function ringPose(side, along, gap) {
  const c = HALF - gap;
  const [x, y] = side === 0 ? [c, along] : side === 1 ? [-c, along] : side === 2 ? [along, c] : [along, -c];
  return { x, y, a: Math.atan2(-y, -x) };
}
// A just-spawned snake: short body, small, driving inward for 1–3 s before wandering.
function makeFresh(id, rnd, side, along) {
  const s = makeSnake(id, rnd, 180, 10 + Math.round(rnd() * 30));
  const p = ringPose(side, Math.max(-HALF + 250, Math.min(HALF - 250, along)), 150 + rnd() * 100);
  Object.assign(s, { x: p.x, y: p.y, a: p.a + (rnd() - 0.5) * 0.6, trail: [{ x: p.x, y: p.y }], aiT: 1 + rnd() * 2 });
  s.cmd = s.a;
  return s;
}
function stepSnake(s, cmd, boost) {
  const d = norm(cmd - s.a), m = turnOf(s.r, boost) * DT;
  s.a += Math.max(-m, Math.min(m, d));
  const v = boost ? VB : V;
  s.x += Math.cos(s.a) * v * DT; s.y += Math.sin(s.a) * v * DT;
  s.trail.push({ x: s.x, y: s.y });
  let L = 0;
  for (let i = s.trail.length - 1; i > 0; i--) {
    L += Math.hypot(s.trail[i].x - s.trail[i - 1].x, s.trail[i].y - s.trail[i - 1].y);
    if (L > s.len) { s.trail.splice(0, i - 1); break; }
  }
}
// Polyline with vertices only every ~40 u (live paths have vertices at bends only).
function pathOf(s) {
  const out = [];
  let last = null;
  for (const p of s.trail) { if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 40) { out.push({ x: p.x, y: p.y }); last = p; } }
  out.push({ x: s.x, y: s.y });
  return out;
}
function segD2(px, py, a, b) { return X.pointSegDist2(px, py, a.x, a.y, b.x, b.y); }

function run(seed, variant) {
  const rnd = rng(seed);
  const C = bot.cfg;
  const me = makeSnake('me', rnd, 150, ME_FOOD);
  me.x *= 0.3; me.y *= 0.3;
  const enemies = Array.from({ length: 14 }, (_, i) => makeEnemy('e' + i, rnd));
  // Ring spawn: our head on the ring facing the centre, FRESH new snakes beside it.
  const spawnMe = (t) => {
    if (SPAWN === 'ring') {
      const side = Math.floor(rnd() * 4), along = (rnd() * 2 - 1) * (HALF - 300);
      const p = ringPose(side, along, RING_GAP);
      Object.assign(me, { x: p.x, y: p.y, a: p.a, cmd: p.a, trail: [{ x: p.x, y: p.y }] });
      for (let i = 0; i < FRESH; i++) enemies[i] = makeFresh(`f${i}@${Math.round(t)}`, rnd, side, along + (rnd() < 0.5 ? -1 : 1) * (100 + rnd() * 400));
    }
    const gap = HALF - Math.max(Math.abs(me.x), Math.abs(me.y));
    return { start: t, food0: me.food, escaping: variant !== 'noEscape' && gap < C.escapeStartGap, escapedAt: null, food30: null };
  };
  let life = spawnMe(0);
  const lifeStats = [];
  let foods = Array.from({ length: 220 }, (_, i) => ({ id: i, x: (rnd() * 2 - 1) * HALF * 0.95, y: (rnd() * 2 - 1) * HALF * 0.95, value: rnd() < 0.2 ? 3 : 1 }));
  let nextFood = 1000;
  const snaps = [];          // truth snapshots for the delayed view
  const sent = [];           // {t, a, boost} commands in send order
  const hist = [];
  let prevCmd = null, prevBoost = false, prevGoal = null;
  let deaths = 0, eaten = 0, reversals = 0, lastCmd = null, lifeStart = 0;
  const lives = [];
  for (let t = 0; t < SIM_SEC; t += DT) {
    // --- truth ---
    let cmdNow = me.a, boostNow = false;
    for (const c of sent) { if (c.t + UP <= t) { cmdNow = c.a; boostNow = c.boost; } else break; }
    stepSnake(me, cmdNow, boostNow);
    for (const e of enemies) {
      e.aiT -= DT;
      if (e.aiT <= 0) { e.aiT = 0.3 + rnd() * 1.5; e.cmd = e.a + (rnd() - 0.5) * 3; e.boost = rnd() < 0.15; }
      // enemies also avoid the border and sometimes swerve at us
      if (Math.max(Math.abs(e.x), Math.abs(e.y)) > HALF - 150) e.cmd = Math.atan2(-e.y, -e.x);
      else if (rnd() < ATTACK && Math.hypot(e.x - me.x, e.y - me.y) < 300) { e.cmd = Math.atan2(me.y + Math.sin(me.a) * 120 - e.y, me.x + Math.cos(me.a) * 120 - e.x); e.boost = true; e.aiT = 0.8; }
      stepSnake(e, e.cmd, e.boost);
    }
    // eat
    const headR = me.r * 1.04;
    foods = foods.filter((f) => {
      if (Math.hypot(f.x - me.x, f.y - me.y) < headR + 12) { eaten += f.value; me.food += f.value; me.r = radiusOf(me.food); me.len += f.value * 0.7; return false; }
      return true;
    });
    while (foods.length < 220) foods.push({ id: nextFood++, x: (rnd() * 2 - 1) * HALF * 0.95, y: (rnd() * 2 - 1) * HALF * 0.95, value: rnd() < 0.2 ? 3 : 1 });
    // death checks
    const gap = HALF - Math.max(Math.abs(me.x), Math.abs(me.y)) - headR;
    let dead = gap < 0;
    for (const e of enemies) {
      if (dead) break;
      const p = pathOf(e);
      for (let k = 0; k + 1 < p.length; k++) if (segD2(me.x, me.y, p[k], p[k + 1]) < (e.r + headR) ** 2) { dead = true; break; }
    }
    // enemies dying on borders just respawn (keeps density); on the ring half the time in ring mode
    for (let i = 0; i < enemies.length; i++) {
      if (Math.max(Math.abs(enemies[i].x), Math.abs(enemies[i].y)) <= HALF) continue;
      const id = 'e' + i + 'r' + Math.round(t);
      enemies[i] = SPAWN === 'ring' && rnd() < 0.5 ? makeFresh(id, rnd, Math.floor(rnd() * 4), (rnd() * 2 - 1) * HALF) : makeEnemy(id, rnd);
    }
    // per-life: escape time (450 u inside), food gained in the first 30 s
    const gapNow = HALF - Math.max(Math.abs(me.x), Math.abs(me.y));
    const age = t - life.start;
    if (life.escapedAt === null && gapNow >= C.escapeDoneGap) life.escapedAt = age;
    if (life.food30 === null && age >= 30) life.food30 = me.food - life.food0;
    if (life.gap5 === undefined && age >= 5) life.gap5 = gapNow;
    if (life.gap10 === undefined && age >= 10) life.gap10 = gapNow;
    if (life.escaping && !X.escapeContinues(gapNow, age, C)) life.escaping = false;
    if (dead) {
      deaths++; lives.push(t - lifeStart); lifeStart = t;
      lifeStats.push({ ...life, dur: age, died: true });
      const n = makeSnake('me', rnd, 150, ME_FOOD); n.x *= 0.3; n.y *= 0.3; Object.assign(me, n);
      life = spawnMe(t);
      sent.length = 0; hist.length = 0; prevCmd = null; prevBoost = false; prevGoal = null; snaps.length = 0; lastCmd = null;
    }
    snaps.push({ t, me: { x: me.x, y: me.y, a: me.a, boost: boostNow, food: me.food, r: me.r, path: pathOf(me) },
      enemies: enemies.map((e) => ({ id: e.id, x: e.x, y: e.y, a: e.a, boost: e.boost, path: pathOf(e), food: e.food, r: e.r })) });
    while (snaps.length > 2 && snaps[1].t <= t - VIEW) snaps.shift();
    const view = snaps[0];
    // --- bot (sees `view`) ---
    const meV = { id: 'me', name: 'me', x: view.me.x, y: view.me.y, angle: view.me.a, foodHeld: view.me.food, baseRadius: view.me.r, headRadius: view.me.r * 1.04, isBoosting: view.me.boost, path: view.me.path };
    const enV = view.enemies.map((e) => ({ id: e.id, name: e.id, x: e.x, y: e.y, angle: e.a, foodHeld: e.food, baseRadius: e.r, headRadius: e.r * 1.04, isBoosting: e.boost, path: e.path }));
    const P = bot.plannerParams(meV, RTT * 1000, false, HALF);
    if (variant === 'old' || variant === 'histOnly') { P.blind = Math.min(0.5, RTT / 2 + 0.05); P.steps = Math.ceil((P.blind + 1.3) / P.dt); }
    const halves = new Float64Array(P.steps).fill(HALF);
    while (hist.length && t - hist[0].t > 3) hist.shift();
    const histMs = hist.map((h) => ({ t: h.t * 1000, a: h.a, boost: h.boost }));
    const plan = X.planMove({
      me: meV, myLen: X.polylineLength(X.bodyPolyline(meV)), enemies: enV, foods, halves,
      prevCmd, prevBoost, prevGoal, golden: null,
      blindCmds: (variant === 'old' || variant === 'blindOnly') ? undefined : X.blindCommands(histMs, t * 1000, P, meV.angle, meV.isBoosting),
      boostAllowed: view.me.food >= C.boostMinFood, escapeBoostAllowed: view.me.food >= C.boostMinFood,
      escape: life.escaping,
    }, P);
    prevCmd = plan.heading; prevBoost = plan.boost; prevGoal = plan.goal;
    hist.push({ t, a: plan.heading, boost: plan.boost });
    sent.push({ t, a: plan.heading, boost: plan.boost });
    while (sent.length > 2 && sent[1].t + UP <= t) sent.shift();
    if (lastCmd !== null && Math.abs(norm(plan.heading - lastCmd)) > Math.PI / 2) reversals++;
    lastCmd = plan.heading;
  }
  lives.push(SIM_SEC - lifeStart);
  lifeStats.push({ ...life, dur: SIM_SEC - life.start, died: false });
  return { deaths, eaten, reversalsPerMin: reversals / (SIM_SEC / 60), medLife: lives.sort((a, b) => a - b)[lives.length >> 1], lifeStats };
}

for (const variant of (process.env.VARIANTS || 'old,new').split(',')) {
  let D = 0, E = 0, R = 0;
  const ML = [], LS = [];
  for (let s = 1; s <= SEEDS; s++) { const r = run(s * 7919, variant); D += r.deaths; E += r.eaten; R += r.reversalsPerMin; ML.push(r.medLife); LS.push(...r.lifeStats); }
  ML.sort((a, b) => a - b);
  let line = `${variant.padEnd(9)} deaths/min ${(D / (SEEDS * SIM_SEC / 60)).toFixed(2)}  food/min ${(E / (SEEDS * SIM_SEC / 60)).toFixed(1)}  cmd reversals/min ${(R / SEEDS).toFixed(1)}  median life ${ML[ML.length >> 1].toFixed(1)} s`;
  if (SPAWN === 'ring') {
    // Lives that could have shown the outcome: escape needs 15 s, food30 needs 30 s alive.
    const esc = LS.filter((l) => l.died ? true : l.dur >= 15).map((l) => (l.escapedAt === null ? Infinity : l.escapedAt)).sort((a, b) => a - b);
    const f30 = LS.filter((l) => l.food30 !== null).map((l) => l.food30);
    const early = LS.filter((l) => l.died && l.dur < 20).length;
    const med = (a) => (a.length ? a.sort((x, y) => x - y)[a.length >> 1].toFixed(0) : '-');
    const g5 = LS.filter((l) => l.gap5 !== undefined).map((l) => l.gap5), g10 = LS.filter((l) => l.gap10 !== undefined).map((l) => l.gap10);
    line += `\n          ring lives ${LS.length}: escaped (450 u in) median ${esc[esc.length >> 1].toFixed(1)} s, within 15 s ${(100 * esc.filter((x) => x <= 15).length / esc.length).toFixed(0)}%` +
      `  food in first 30 s ${(f30.reduce((a, b) => a + b, 0) / Math.max(1, f30.length)).toFixed(1)} (n ${f30.length})  died < 20 s ${(100 * early / LS.length).toFixed(1)}%` +
      `\n          median gap from the wall at 5 s ${med(g5)} u (n ${g5.length}), at 10 s ${med(g10)} u (n ${g10.length})`;
  }
  console.log(line);
}
