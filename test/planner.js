// Offline scenario checks for the v4 planner, through the built IIFE's pure exports.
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

const bot = global.__vrBot, X = bot.pure;
let fail = 0;
const ok = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === undefined ? '' : '   got: ' + JSON.stringify(extra))); if (!cond) fail++; };
const deg = (a) => +(a * 180 / Math.PI).toFixed(1);
const HALF = 1225; // live border half observed in the demo arena

const snake = (id, x, y, angle, food, pathPts, opts = {}) => ({
  id, name: id, x, y, angle, foodHeld: food, baseRadius: 13.2, headRadius: 13.7,
  isBoosting: !!opts.boost, path: pathPts.map(([px, py]) => ({ x: px, y: py })), updatedAt: Date.now(),
});
const ME = (x, y, angle) => snake('me', x, y, angle, 30, [[x - Math.cos(angle) * 60, y - Math.sin(angle) * 60]]);
const params = (me, rtt = 500, leader = false) => bot.plannerParams(me, rtt, leader, HALF);
const halves = (P, h = HALF) => new Float64Array(P.steps).fill(h);
const pellets = (cx, cy, n, value, spread = 30) => Array.from({ length: n }, (_, i) => ({
  id: 1000 + i + Math.round(cx * 7 + cy * 13), x: cx + Math.cos(i * 2.4) * spread * (i / n), y: cy + Math.sin(i * 2.4) * spread * (i / n), value,
}));
const S = (me, P, extra = {}) => ({
  me, myLen: 60, enemies: [], foods: [], halves: halves(P), prevCmd: me.angle, prevBoost: false,
  prevGoal: null, golden: null, boostAllowed: true, escapeBoostAllowed: true, ...extra,
});

// ---- geometry + units -------------------------------------------------------
{
  ok('U1 pointSegDist2 interior', Math.abs(X.pointSegDist2(5, 3, 0, 0, 10, 0) - 9) < 1e-9);
  ok('U2 pointSegDist2 clamps to endpoint', Math.abs(X.pointSegDist2(-4, 3, 0, 0, 10, 0) - 25) < 1e-9);
  ok('U3 pointSegDist2 degenerate segment', Math.abs(X.pointSegDist2(3, 4, 0, 0, 0, 0) - 25) < 1e-9);
  const s = snake('a', 100, 0, 0, 10, [[0, 0], [60, 0]]);
  const pl = X.bodyPolyline(s);
  ok('U4 head appended when last vertex trails it', pl.length === 6 && pl[4] === 100, pl);
  ok('U5 polyline length', X.polylineLength(pl) === 100);
  const s2 = snake('b', 60, 0, 0, 10, [[0, 0], [60, 0]]);
  ok('U6 head not duplicated when last vertex is the head', X.bodyPolyline(s2).length === 4);
  const me = ME(0, 0, 0);
  const P = params(me, 500);
  ok('U7 blind/viewLag from RTT 500ms', Math.abs(P.blind - 0.6) < 1e-9 && Math.abs(P.viewLag - 0.35) < 1e-9, [P.blind, P.viewLag]);
  const out = new Float64Array(P.steps * 2);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, 0, P.baseSpeed, P, out);
  const T = P.steps * P.dt;
  ok('U8 straight run covers base_speed·T (u/s units)', Math.abs(out[2 * P.steps - 2] - 138.516 * T) < 1e-6, [out[2 * P.steps - 2], 138.516 * T]);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, Math.PI / 2, P.baseSpeed, P, out);
  const iBlind = Math.round(P.blind / P.dt) - 1;
  ok('U9 no turn before the input lands (blind)', Math.abs(out[2 * iBlind + 1]) < 1e-9, out[2 * iBlind + 1]);
  ok('U10 turned after blind', out[2 * P.steps - 1] > 50, out[2 * P.steps - 1]);
}

// ---- measured turn limits (docs/PROTOCOL.md "Maximum turn rate") ---------------
{
  const law = (r) => 7.4661 - 0.14146 * r;
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  ok('W1 own cruise/boost limits at food 10 (r 13.137)', near(X.maxTurnRate(13.137, false, true), law(13.137)) && near(X.maxTurnRate(13.137, true, true), law(13.137) * 0.8502),
    [X.maxTurnRate(13.137, false, true), X.maxTurnRate(13.137, true, true)]);
  ok('W2 size lowers the limit (r 18.378: 4.87 rad/s)', near(X.maxTurnRate(18.378, false, true), law(18.378)) && X.maxTurnRate(18.378, false, true) < 4.87);
  ok('W3 beyond the line: enemies keep the largest measured size, we follow our measured table',
    near(X.maxTurnRate(25, false, false), law(21.6)) && near(X.maxTurnRate(25, false, true), 3.739) && near(X.maxTurnRate(20, false, false), law(20)));
  ok('W3b own table: continuous at r 21.6, interpolated, flat 1.348 (boost 1.145) from r 37.6',
    near(X.maxTurnRate(21.6, false, true), law(21.6)) && near(X.maxTurnRate(36.5, false, true), (1.661 + 1.467) / 2)
    && near(X.maxTurnRate(45, false, true), 1.348) && near(X.maxTurnRate(60, false, true), 1.348)
    && Math.abs(X.maxTurnRate(53, true, true) - 1.145) < 0.002,
    [X.maxTurnRate(36.5, false, true), X.maxTurnRate(45, false, true), X.maxTurnRate(53, true, true)]);
  ok('W4 below the data / unknown size: the smallest measured size',
    near(X.maxTurnRate(10, false, true), law(13.1)) && near(X.maxTurnRate(undefined, false, false), law(13.1)));
  const big = snake('me', 0, 0, 0, 900, [[-60, 0]]);
  big.baseRadius = 20; big.headRadius = 20.8;
  const Pb = params(big);
  ok('W5 planner limits follow our size and boost', near(Pb.turnCruise, law(20)) && near(Pb.turnBoost, law(20) * 0.8502) && Pb.turnRate === undefined, [Pb.turnCruise, Pb.turnBoost]);
  // First step after commands that already steer hard left: the turn equals that step's limit.
  const out = new Float64Array(Pb.steps * 2);
  X.simulateHead(0, 0, 0, Math.PI / 2, Pb.boostSpeed, Math.PI / 2, Pb.boostSpeed, Pb, out);
  const boostTurn = Math.atan2(out[1], out[0]);
  X.simulateHead(0, 0, 0, Math.PI / 2, Pb.baseSpeed, Math.PI / 2, Pb.baseSpeed, Pb, out);
  const cruiseTurn = Math.atan2(out[1], out[0]);
  ok('W6 simulated turn per step = limit of that step\'s boost state', near(boostTurn, Pb.turnBoost * Pb.dt) && near(cruiseTurn, Pb.turnCruise * Pb.dt), [boostTurn, cruiseTurn]);
  const P = params(ME(0, 0, 0));
  const eBoost = X.buildObstacle(snake('e', 300, 0, 0, 40, [[240, 0]], { boost: true }), 13.7, P);
  const eHuge = X.buildObstacle({ ...snake('h', 300, 0, 0, 2000, [[240, 0]]), baseRadius: 30 }, 13.7, P);
  ok('W7 obstacles carry their own limit (boosting enemy: cruise limit, it can drop boost to turn; huge enemy capped at r 21.6)',
    near(eBoost.turnRate, law(13.2)) && near(eHuge.turnRate, law(21.6)), [eBoost.turnRate, eHuge.turnRate]);
  // I1 geometry: a hunter that turns slower has less chance to reach our line first.
  const me = ME(0, 0, 0);
  const Pi = params(me);
  const path = new Float64Array(Pi.steps * 2);
  X.simulateHead(0, 0, 0, 0, Pi.baseSpeed, 0, Pi.baseSpeed, Pi, path);
  const small = X.buildObstacle(snake('h', 250, 200, 0, 40, [[150, 200]], { boost: true }), me.headRadius, Pi);
  const large = X.buildObstacle({ ...snake('h', 250, 200, 0, 770, [[150, 200]], { boost: true }), baseRadius: 21.6 }, me.headRadius, Pi);
  const rs = X.scoreTrajectory(path, [small], halves(Pi), Pi).risk, rl = X.scoreTrajectory(path, [large], halves(Pi), Pi).risk;
  ok('W8 interception risk uses the enemy\'s limit (large hunter < small hunter)', rl < rs, [rl, rs]);
}

// ---- latency: replayed command history, stale own position --------------------
{
  const me = ME(0, 0, 0);
  const P = params(me, 500); // blind 0.6 s → 10 steps
  const now = 100000;
  const hist = [{ t: now - 700, a: 0, boost: false }, { t: now - 480, a: Math.PI / 2, boost: true }];
  const bc = X.blindCommands(hist, now, P, 1.0, false);
  ok('B1 blind window has ceil(blind/dt) steps', bc.length === 2 * Math.ceil(P.blind / P.dt - 1e-9), bc.length);
  // step i applies the command sent at now − 600 + 60·i ms
  ok('B2 replays the command in force at each send time', bc[0] === 0 && bc[2] === 0 && bc[4] === Math.PI / 2 && bc[18] === Math.PI / 2, Array.from(bc));
  ok('B3 replays boost as speed', bc[1] === P.baseSpeed && bc[19] === P.boostSpeed);
  const none = X.blindCommands([], now, P, 1.0, true);
  ok('B4 no history: current heading and boost state', none[0] === 1.0 && none[1] === P.boostSpeed);
  const a = new Float64Array(P.steps * 2), b2 = new Float64Array(P.steps * 2);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, 0, P.baseSpeed, P, a);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, 0, P.baseSpeed, P, b2, bc);
  ok('B5 a turn already sent shows in the blind window', b2[2 * 4 + 1] > 1 && Math.abs(a[2 * 4 + 1]) < 1e-9, [b2[9], a[9]]);
  const Ps = bot.plannerParams(me, 500, false, HALF, 0.4);
  ok('B6 own staleness extends the blind window', Math.abs(Ps.blind - 1.0) < 1e-9 && Ps.steps > P.steps, [Ps.blind, Ps.steps]);
}

// ---- starting inside a margin ---------------------------------------------------
{
  const me = ME(0, 0, 0);
  const P = params(me, 500);
  // Parallel body 30 u away: inside its pad (rBody ≈ 34.9), outside contact (≈ 26.9).
  const side = snake('s', 400, 30, 0, 50, [[-400, 30]]);
  const o = X.buildObstacle(side, me.headRadius, P);
  const st = X.startMargins(me, [o], HALF, P);
  ok('M1 start inside the pad is detected', st.inside && st.inside[0] === 1, st);
  const out = new Float64Array(P.steps * 2);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, 0, P.baseSpeed, P, out);
  ok('M2 without it, straight is a step-1 hit', X.scoreTrajectory(out, [o], halves(P), P).hitT === P.dt);
  const straight = X.scoreTrajectory(out, [o], halves(P), P, st);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, -Math.PI / 2, P.baseSpeed, P, out);
  const away = X.scoreTrajectory(out, [o], halves(P), P, st);
  ok('M3 with it, parallel is no hit but riskier than leaving', straight.hitT === Infinity && away.hitT === Infinity && straight.risk > away.risk + 0.3, [straight, away]);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, Math.PI / 2, P.baseSpeed, P, out);
  ok('M4 turning into the body is still a hit', Number.isFinite(X.scoreTrajectory(out, [o], halves(P), P, st).hitT));
  const plan = X.planMove(S(me, P, { enemies: [side] }), P);
  ok('M5 planner leaves the pad on the far side', !plan.unsafe && Math.sin(plan.heading) < -0.3, { heading: deg(plan.heading), unsafe: plan.unsafe, hitT: plan.hitT });

  // Border: head 20 u from the top edge (hard margin 40), running along it.
  const yb = HALF - me.headRadius - 20;
  const meB = ME(0, yb, 0);
  const PB = params(meB, 500);
  const planB = X.planMove(S(meB, PB), PB);
  ok('M6 inside the hard border margin: turns inward, not a blind hit', !planB.unsafe && Math.sin(planB.heading) < -0.3, { heading: deg(planB.heading), unsafe: planB.unsafe, hitT: planB.hitT });
  // Once out of the margin, coming back into it is a hit again.
  const tr = new Float64Array(PB.steps * 2);
  for (let i = 0; i < PB.steps; i++) {
    const gap = i < 3 ? 20 : (i < 8 ? 60 : 30);
    tr[2 * i] = 0; tr[2 * i + 1] = HALF - meB.headRadius - gap;
  }
  const re = X.scoreTrajectory(tr, [], halves(PB), PB, X.startMargins(meB, [], HALF, PB));
  ok('M7 re-entering the hard margin after leaving it is a hit', Math.abs(re.hitT - 9 * PB.dt) < 1e-9, re);
}

// ---- trajectory scoring -------------------------------------------------------
{
  const me = ME(0, 0, 0);
  const P = params(me, 200);
  const wall = snake('w', 120, 300, Math.PI / 2, 50, [[120, -300]]);
  const o = X.buildObstacle(wall, me.headRadius, P);
  const out = new Float64Array(P.steps * 2);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, 0, P.baseSpeed, P, out);
  const sc = X.scoreTrajectory(out, [o], halves(P), P);
  ok('S1 straight into a body segment collides', Number.isFinite(sc.hitT), sc);
  const contactX = 120 - o.rBody;
  const idx = Math.round(sc.hitT / P.dt) - 1;
  ok('S2 contact where head meets body radius', Math.abs(out[2 * idx] - contactX) <= P.baseSpeed * P.dt + 1e-6, [out[2 * idx], contactX]);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, Math.PI, P.baseSpeed, P, out);
  ok('S3 turning away clears it', X.scoreTrajectory(out, [o], halves(P), P).hitT === Infinity);
  // The old feeler only sampled path vertices; a 2-vertex body with a long
  // straight middle must still block.
  const longStraight = snake('l', 150, 600, Math.PI / 2, 50, [[150, -600]]);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, 0, P.baseSpeed, P, out);
  ok('S4 mid-segment of a 2-vertex body blocks', Number.isFinite(X.scoreTrajectory(out, [X.buildObstacle(longStraight, me.headRadius, P)], halves(P), P).hitT));
}

// ---- planner scenarios ---------------------------------------------------------
{
  const me = ME(0, 0, 0);
  const P = params(me);
  const plan = X.planMove(S(me, P, { foods: pellets(300, 150, 6, 1) }), P);
  const want = Math.atan2(150, 300);
  ok('P1 open field: goes for food', plan.goal.kind === 'food' && Math.abs(X.normAngle(plan.heading - want)) < 0.8 && !plan.unsafe,
    { kind: plan.goal.kind, heading: deg(plan.heading), want: deg(want), unsafe: plan.unsafe });
}
{
  const me = ME(0, 0, 0);
  const P = params(me);
  const wall = snake('w', 160, 400, Math.PI / 2, 80, [[160, -400]]);
  const plan = X.planMove(S(me, P, { enemies: [wall], foods: pellets(320, 0, 10, 3) }), P);
  ok('P2 remains behind a body wall: no path through it', !plan.unsafe && Math.abs(plan.heading) > 0.9,
    { heading: deg(plan.heading), unsafe: plan.unsafe, hitT: plan.hitT });
}
{
  const me = ME(0, 0, 0);
  const P = params(me);
  // 420 u: with 0.6 s before a new command lands, closer head-ons (contact at
  // 260 u is ≈0.64 s away) are already decided.
  const rival = snake('r', 420, 0, Math.PI, 40, [[580, 0]]);
  const plan = X.planMove(S(me, P, { enemies: [rival] }), P);
  ok('P3 head-on enemy: turns off the line', !plan.unsafe && Math.abs(plan.heading) > Math.PI / 4,
    { heading: deg(plan.heading), unsafe: plan.unsafe });
}
{
  const me = ME(HALF - 170, 0, 0);
  const P = params(me);
  const plan = X.planMove(S(me, P), P);
  ok('P4 border ahead: turns back inside, no border contact', !plan.unsafe && Math.cos(plan.heading) < 0.5,
    { heading: deg(plan.heading), unsafe: plan.unsafe });
  // Shrinking at 60 u/s, 170 u is inside the hard margin before a command can
  // land (0.6 s blind); 260 u leaves room for the U-turn.
  const me2 = ME(HALF - 260, 0, 0);
  const P2 = params(me2);
  const shrink = new Float64Array(P2.steps).map((_, i) => HALF - 60 * (i + 1) * P2.dt);
  const plan2 = X.planMove(S(me2, P2, { halves: shrink }), P2);
  ok('P5 shrinking border respected', !plan2.unsafe, { heading: deg(plan2.heading), hitT: plan2.hitT });
}
{
  // Contested remains: enemy beats our base-speed ETA but not our boost ETA.
  const me = ME(0, 0, 0);
  const P = params(me);
  const rival = snake('r', 400, 400, -Math.PI / 2, 40, [[400, 460]]);
  const foods = pellets(400, 0, 10, 3);
  const plan = X.planMove(S(me, P, { enemies: [rival], foods }), P);
  ok('P6 contested remains: race with boost', plan.goal.kind === 'remains' && plan.goal.wantBoost && plan.boost,
    { kind: plan.goal.kind, wantBoost: plan.goal.wantBoost, boost: plan.boost, heading: deg(plan.heading) });
  const planNo = X.planMove(S(me, P, { enemies: [rival], foods, boostAllowed: false, escapeBoostAllowed: false }), P);
  ok('P7 boost not allowed -> no boost', planNo.boost === false);
}
{
  // Corridor ±70 (contact radius ~35) with a wall 90 ahead: a U-turn needs a
  // 45-unit diameter and the blind run already reaches x≈41, so nothing is safe.
  const me = ME(0, 0, 0);
  const P = params(me);
  const box = (w, ahead) => [
    snake('n', -300, w, 0, 50, [[300, w]]),
    snake('s', -300, -w, 0, 50, [[300, -w]]),
    snake('e', ahead, -300, Math.PI / 2, 50, [[ahead, 300]]),
  ];
  const plan = X.planMove(S(me, P, { enemies: box(70, 90) }), P);
  ok('P8 boxed: unavoidable contact reported, heading still finite', plan.unsafe && Number.isFinite(plan.heading), { unsafe: plan.unsafe, hitT: plan.hitT });
  // Corridor ±120, wall 150 ahead: the only safe move is the U-turn west.
  const plan2 = X.planMove(S(me, P, { enemies: box(120, 150) }), P);
  ok('P9 corridor: escapes by U-turn', !plan2.unsafe && Math.cos(plan2.heading) < 0, { heading: deg(plan2.heading), unsafe: plan2.unsafe, hitT: plan2.hitT });
}
{
  // Cut-off feasibility scales with our length.
  const me = snake('me', 150, 100, Math.PI / 2, 120, [[150, -200]]);
  const P = params(me);
  const prey = snake('p', -300, 200, 0, 100, [[-420, 200]]);
  const o = X.buildObstacle(prey, me.headRadius, P);
  const longCut = X.planCut(me, 300, o, P, P.baseSpeed);
  const shortCut = X.planCut(me, 50, o, P, P.baseSpeed);
  ok('C1 long body: cut found ahead of the prey', !!longCut && longCut.qx > -152 && Math.abs(longCut.qy - 200) < 1e-6, longCut);
  ok('C2 lead inside [need, cover]', !!longCut && longCut.lead >= o.rHead / o.v + P.cutSafetySec && longCut.lead <= 300 / P.baseSpeed, longCut && longCut.lead);
  ok('C3 short body: no cut (window closed)', shortCut === null, shortCut);
  const goal = X.chooseGoal(S(me, P, { myLen: 300, enemies: [prey] }), [o], P);
  ok('C4 cut chosen as goal when nothing better', goal.kind === 'cut', goal);
  // Same geometry, prey turned to face us: a threat, not prey.
  const facing = snake('f', -300, 200, Math.atan2(100 - 200, 150 + 300), 100, [[-420, 230]]);
  const of = X.buildObstacle(facing, me.headRadius, P);
  const g2 = X.chooseGoal(S(me, P, { myLen: 300, enemies: [facing] }), [of], P);
  ok('C6 head pointed at us is never a cut target', g2.kind !== 'cut', g2);
  // Stale data: an enemy not updated for 0.4 s is dead-reckoned 0.4 s further.
  const fresh = X.buildObstacle(prey, me.headRadius, P);
  const stale = X.buildObstacle({ ...prey, staleSec: 0.4 }, me.headRadius, P);
  ok('C7 stale enemy head advanced by v·staleSec', Math.abs((stale.hx - fresh.hx) - P.baseSpeed * 0.4) < 1e-6, [stale.hx, fresh.hx]);
  const Pl = params(me, 500, true);
  ok('C5 leader: lower aggression, wider clearance', Math.abs(Pl.aggression - P.aggression * bot.cfg.leaderAggressionMul) < 1e-9 && Pl.aggression < P.aggression && Pl.pad > P.pad);
}

// ---- interception + commitment ------------------------------------------------
{
  // Boosting enemy running parallel 200 to our left and ahead: its straight
  // path never touches ours, but it can turn in and reach our line first.
  const me = ME(0, 0, 0);
  const P = params(me);
  const hunter = snake('h', 250, 200, 0, 40, [[150, 200]], { boost: true });
  const o = X.buildObstacle(hunter, me.headRadius, P);
  const out = new Float64Array(P.steps * 2);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, 0, P.baseSpeed, P, out);
  const straight = X.scoreTrajectory(out, [o], halves(P), P);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, Math.PI, P.baseSpeed, P, out);
  const away = X.scoreTrajectory(out, [o], halves(P), P);
  ok('I1 no contact on either path, but the interceptable one carries risk',
    straight.hitT === Infinity && away.hitT === Infinity && straight.risk > away.risk + 0.1, { straight, away });
  // The death pattern from the live traces: a head ahead-left turning across our
  // line toward the remains we are after.
  const crosser = snake('c', 260, 220, -Math.PI / 2 - 0.2, 40, [[280, 320]]);
  const oc = X.buildObstacle(crosser, me.headRadius, P);
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, 0, P.baseSpeed, P, out);
  const straightC = X.scoreTrajectory(out, [oc], halves(P), P);
  const plan = X.planMove(S(me, P, { enemies: [crosser], foods: pellets(320, 0, 10, 3) }), P);
  // Risk adds up only until a path's hit, so with interceptBoost (every head may
  // boost) the straight path that hits at 1.3 s carries less of it than the escape.
  ok('I2 crossing head ahead: straight on hits it, the chosen path makes no contact', !plan.unsafe && straightC.hitT !== Infinity,
    { heading: deg(plan.heading), risk: plan.risk, straight: straightC });
  // A cruising head 260 u to the side cannot reach our line at its own speed
  // within the horizon, but can by boosting (free live, 3 of 5 killers in run 4).
  const cruiser = snake('k', 200, 260, 0, 40, [[100, 260]]);
  const Poff = { ...P, interceptBoost: false };
  X.simulateHead(0, 0, 0, 0, P.baseSpeed, 0, P.baseSpeed, P, out);
  const onB = X.scoreTrajectory(out, [X.buildObstacle(cruiser, me.headRadius, P)], halves(P), P);
  const offB = X.scoreTrajectory(out, [X.buildObstacle(cruiser, me.headRadius, Poff)], halves(P), Poff);
  ok('I3 interceptBoost: a cruising head that can boost across our line adds risk, at its own speed none',
    P.interceptBoost === true && onB.hitT === Infinity && offB.hitT === Infinity && onB.risk > offB.risk + 0.05,
    { on: onB, off: offB, ib: P.interceptBoost });
  // With nothing worth chasing, roam must not pick a side by itself.
  const roam = X.planMove(S(me, P), P);
  ok('R1 roam with no threat holds the heading', roam.goal.kind === 'roam' && Math.abs(roam.heading) < 0.2, deg(roam.heading));

  // Symmetric escape: wall dead ahead, open both ways. Starting from a command
  // to one side, the planner must not flip to the mirror-image side.
  const me2 = ME(0, 0, 0);
  const P2 = params(me2);
  // head 1,400 u off: beyond a boosting head's reach in the horizon, so both ways stay equal
  const wall = snake('w', 170, 1400, Math.PI / 2, 80, [[170, -1400]]);
  const behind = pellets(330, 0, 8, 1); // goal straight ahead, behind the wall: both escapes equal
  const left = X.planMove(S(me2, P2, { enemies: [wall], foods: behind, prevCmd: Math.PI / 2 }), P2);
  const right = X.planMove(S(me2, P2, { enemies: [wall], foods: behind, prevCmd: -Math.PI / 2 }), P2);
  ok('H1 keeps the left escape it already committed to', Math.sin(left.heading) > 0.3, deg(left.heading));
  ok('H2 keeps the right escape it already committed to', Math.sin(right.heading) < -0.3, deg(right.heading));
  // ...but a committed heading into a body is abandoned.
  const into = X.planMove(S(me2, P2, { enemies: [wall], foods: behind, prevCmd: 0 }), P2);
  ok('H3 an unsafe current command is abandoned', !into.unsafe && Math.abs(into.heading) > 0.9, { heading: deg(into.heading), unsafe: into.unsafe });
  // Boost is never chosen when not allowed, even if the last command boosted.
  const nb = X.planMove(S(me2, P2, { enemies: [wall], prevCmd: Math.PI / 2, prevBoost: true, boostAllowed: false, escapeBoostAllowed: false }), P2);
  ok('H4 no boost when not allowed (prev command boosted)', nb.boost === false);
}

// ---- spawn escape (live: ring spawns 180–232 u inside the border) ------------------
{
  const C = bot.cfg;
  ok('Z1 an escape ends at escapeDoneGap or escapeMaxSec, beyond the 180–232 u ring',
    X.escapeContinues(200, 5, C) && !X.escapeContinues(C.escapeDoneGap, 5, C) && !X.escapeContinues(200, C.escapeMaxSec, C)
    && C.escapeDoneGap > 350, [C.escapeDoneGap, C.escapeMaxSec]);
  // Bottom wall, 180 u inside, running east toward wall-side remains (the live
  // stall pattern); the centre is due north.
  const y0 = -(HALF - 180);
  const me = snake('me', 0, y0, 0, 12, [[-60, y0]]);
  const P = params(me);
  const remains = pellets(320, -(HALF - 120), 8, 3);
  const prey = snake('p', 150, y0 + 260, Math.PI, 60, [[400, y0 + 260]]);
  const obsPrey = [X.buildObstacle(prey, me.headRadius, P)];
  const gOff = X.chooseGoal(S(me, P, { foods: remains, myLen: 400, enemies: [prey] }), obsPrey, P);
  const gOn = X.chooseGoal(S(me, P, { foods: remains, myLen: 400, enemies: [prey], escape: true }), obsPrey, P);
  ok('Z2 escaping: centre goal over wall-side remains and cut-offs (control: remains or cut without it)',
    gOn.kind === 'escape' && gOn.x === 0 && gOn.y === 0 && (gOff.kind === 'remains' || gOff.kind === 'cut'), { gOn, gOff: gOff.kind });
  const off = X.planMove(S(me, P, { foods: remains, prevCmd: 0 }), P);
  const on = X.planMove(S(me, P, { foods: remains, prevCmd: 0, escape: true }), P);
  ok('Z3 escaping turns off the wall-side chase toward the centre (control: without it, it keeps running along the wall)',
    on.goal.kind === 'escape' && Math.sin(on.heading) > 0.5 && !on.unsafe && off.goal.kind === 'remains' && Math.sin(off.heading) < 0.5,
    { on: deg(on.heading), off: deg(off.heading), offGoal: off.goal.kind });
  // A body across the way in, 200 u north (closer, the 0.6 s blind run north
  // already decides it): the escape must not buy progress with contact.
  const wall = snake('w', 320, y0 + 200, Math.PI, 80, [[-320, y0 + 200]]);
  const meN = { ...me, angle: Math.PI / 2 };
  const PN = params(meN);
  const north = new Float64Array(PN.steps * 2);
  X.simulateHead(meN.x, meN.y, meN.angle, Math.PI / 2, PN.baseSpeed, Math.PI / 2, PN.baseSpeed, PN, north);
  const northScore = X.scoreTrajectory(north, [X.buildObstacle(wall, meN.headRadius, PN)], halves(PN), PN);
  const blocked = X.planMove(S(meN, PN, { enemies: [wall], prevCmd: Math.PI / 2, escape: true }), PN);
  ok('Z4 escaping never trades contact for progress (straight in would hit)',
    northScore.hitT !== Infinity && blocked.goal.kind === 'escape' && !blocked.unsafe && blocked.hitT === Infinity,
    { northHitT: northScore.hitT, heading: deg(blocked.heading), unsafe: blocked.unsafe, hitT: blocked.hitT });
}

// ---- data helpers ----------------------------------------------------------------
{
  const top = X.parseLeaderboardTop([{ id: 'a', name: 'A', food_held: 287 }, { id: 'b', food_held: 235 }, { id: 'me', food_held: 100 }, { foo: 1 }]);
  ok('L1 leaderboard parsed (snake_case, junk dropped)', top.length === 3 && top[0].food === 287);
  ok('L2 listed rank', X.leaderboardRank(top, 'me', 100) === 3);
  ok('L3 unlisted rank = 1 + bigger', X.leaderboardRank(top.slice(0, 2), 'x', 240) === 2);
  ok('L4 unlisted leader', X.leaderboardRank(top.slice(0, 2), 'x', 300) === 1);
  ok('L5 empty -> null', X.leaderboardRank([], 'x', 1) === null);
  const g = { phase: '', x: 0, y: 0, value: 0, at: 0 };
  X.applyGoldenBall(g, { type: 'golden_ball_spawned', x: 10, y: -20, value: 55 }, 1);
  ok('G1 spawned -> loose with position/value', g.phase === 'loose' && g.x === 10 && g.value === 55);
  X.applyGoldenBall(g, { type: 'golden_ball_picked_up', snake_id: 'z', value: 55 }, 2);
  ok('G2 picked up -> held', g.phase === 'held');
  X.applyGoldenBall(g, { type: 'golden_ball_cashed_out' }, 3);
  ok('G3 cashed out -> cleared', g.phase === '');
  const cl = X.clusterFood([{ x: 5, y: 5, value: 3 }, { x: 15, y: 5, value: 3 }, { x: 25, y: 5, value: 1 }, { x: 500, y: 5, value: 1 }], 80);
  const big = cl.find((c) => c.value === 7);
  ok('F1 clusters: value sums + big share', cl.length === 2 && big && big.big === 6, cl);
}

// ---- cost ---------------------------------------------------------------------
{
  const me = ME(0, 0, 0);
  const P = params(me);
  const enemies = [];
  for (let i = 0; i < 24; i++) {
    const a = i * 0.7, r = 150 + i * 30;
    const x = Math.cos(a) * r, y = Math.sin(a) * r;
    const body = Array.from({ length: 10 }, (_, k) => [x - Math.cos(a + k * 0.2) * 25 * (10 - k), y - Math.sin(a + k * 0.2) * 25 * (10 - k)]);
    enemies.push(snake('e' + i, x, y, a + Math.PI / 2, 80, body));
  }
  const foods = [];
  for (let i = 0; i < 300; i++) foods.push({ id: i, x: Math.cos(i) * (i * 3), y: Math.sin(i * 1.3) * (i * 3), value: i % 4 === 0 ? 3 : 1 });
  const s = S(me, P, { enemies, foods, myLen: 200 });
  for (let i = 0; i < 5; i++) X.planMove(s, P);
  const n = 40, t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) X.planMove(s, P);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / n;
  console.log(`      planMove: ${ms.toFixed(2)} ms/tick with 24 snakes x 11 vertices, 300 pellets`);
  ok('K1 planner under 15 ms/tick in a crowded view', ms < 15, ms);
}

console.log(fail === 0 ? '\nALL PASS' : `\n${fail} FAILED`);
process.exit(fail === 0 ? 0 : 1);
