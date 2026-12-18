// Player tracks from wire captures (pure; no I/O). Time base is the server tick:
// the demo server sends one 'T' frame per tick, so tick order is exact even when
// frames arrive bunched and seconds late (rare label glitches: tickLabels).
//
// Other players' positions arrive only in SYNC/SPAWN entries (~every 10 ticks);
// UPDATE entries carry heading and boost every tick. Positions in between are
// dead-reckoned with the welcome cfg speeds, and the miss at the next sync is
// kept as `drift`: it measures how well that motion model matches the server.

'use strict';

const W = require('./legacy-wire');
const { frameBytes } = require('./capture');

const TWO_PI = Math.PI * 2;
const normAngle = (a) => { a = (a + Math.PI) % TWO_PI; if (a < 0) a += TWO_PI; return a - Math.PI; };
const NEAR_US = 350; // "near" = enemy head within this many units of ours

function readCfg(c) {
  return {
    tickRate: c.tick_rate || 20,
    baseSpeed: c.base_speed || 138.516,
    boostSpeed: c.boost_speed || 271.796,
    turnRate: c.turn_rate || 6.09,
    worldHalf: c.world_half_size || 3000,
  };
}

// ---- capture → sessions (one per game connection) -----------------------------
function splitSessions(records) {
  const sessions = new Map();
  const get = (c) => {
    let s = sessions.get(c);
    if (!s) {
      s = { conn: c, localId: null, cfg: readCfg({}), tails: [], foodEvents: [], borders: [], kills: [], inputs: [], bot: [],
        decode: { tails: [0, 0], foods: [0, 0], kill: [0, 0], minimap: [0, 0], input: [0, 0] }, minimapTrailing: 0 };
      sessions.set(c, s);
    }
    return s;
  };
  for (let ord = 0; ord < records.length; ord++) {
    const r = records[ord];
    if (r.k === 'ev') { if (r.ev === 'BOT' && Number.isInteger(r.c) && r.c >= 0) get(r.c).bot.push(r); continue; }
    if (r.k || !Number.isInteger(r.c)) continue;
    const s = get(r.c);
    if (r.j !== undefined) {
      if (r.d !== 'r') continue;
      let m;
      try { m = JSON.parse(r.j); } catch (_) { continue; }
      if (m.type === 'client_message' && m.data) m = m.data;
      if (m.type === 'welcome') { s.localId = m.id; s.cfg = readCfg(m.cfg || {}); }
      else if (m.type === 'initial_state' || m.type === 'foods_snapshot') {
        s.foodEvents.push({ ord, kind: 'snapshot', foods: (m.foods || []).map((f) => ({ id: f.id, x: f.x, y: f.y, value: f.value ?? f.v ?? 1 })) });
      } else if (m.type === 'foods' || m.type === 'foods_diff') {
        s.foodEvents.push({ ord, kind: 'diff', adds: (m.added || m.foods || []).map((f) => ({ id: f.id, x: f.x, y: f.y, value: f.value || f.v || 1 })), removes: m.removed || [] });
      } else if (m.type === 'border_state') {
        s.borders.push({ ord, t: r.t, tick: m.tick, half: m.half_size, target: m.target_half_size, speed: m.speed || 0, pending: m.pending || '' });
      }
      continue;
    }
    const u8 = frameBytes(r);
    if (r.d === 's') {
      if (u8[0] === W.OP.INPUT) {
        const i = W.decodeInput(u8);
        if (i) { s.decode.input[i.exact ? 0 : 1]++; s.inputs.push({ ord, t: r.t, seq: i.seq, dir: i.dir, boost: i.boost }); }
      }
      continue;
    }
    if (u8[0] === W.OP.TAILS) {
      const f = W.decodeTails(u8);
      if (f) { s.decode.tails[f.exact ? 0 : 1]++; f.ord = ord; f.t = r.t; s.tails.push(f); }
    } else if (u8[0] === W.OP.FOODS) {
      const f = W.decodeFoods(u8);
      if (f) { s.decode.foods[f.exact ? 0 : 1]++; s.foodEvents.push({ ord, kind: 'diff', tick: f.tick, adds: f.adds, removes: f.removes }); }
    } else if (u8[0] === W.OP.KILL) {
      const k = W.decodeKill(u8);
      if (k) { s.decode.kill[k.exact ? 0 : 1]++; s.kills.push({ ord, t: r.t, ...k }); }
    } else if (u8[0] === W.OP.MINIMAP) {
      const m = W.decodeMinimap(u8);
      if (m) { s.decode.minimap[m.exact ? 0 : 1]++; s.minimapTrailing += m.trailing; }
    }
  }
  const out = [...sessions.values()].filter((s) => s.tails.length > 0);
  for (const s of out) {
    const L = tickLabels(s.tails, s.localId);
    s.tails.forEach((f, k) => { f.simTick = L.sim[k]; f.suspect = L.suspect[k] === 1; });
    s.labelStats = L.stats;
  }
  return out;
}

// ---- tails → segments -------------------------------------------------------------
// A segment is one continuous visibility of one snake (spawn/sync … clear).
// Arrays are indexed by tick − start. px/py are NaN where no position arrived.
// boostKnown[i] = 1 when tick i's boost flag came from an UPDATE entry
// (SPAWN/SYNC entries carry none; reconstruct() infers it at syncs).
function newSegment(e, tick) {
  return { id: e.id, name: e.name || null, start: tick, n: 0, end: null, endReason: 'open',
    a: [], boost: [], boostKnown: [], px: [], py: [], food: [], r: [], seen: [] };
}

// ---- tick labels -----------------------------------------------------------------------
// Live, "a label skipped, then the same label twice" came from two different server
// behaviours (2 cases in ~9000 frames, both checked against SYNC positions):
//  - relabel: physics advanced one tick per frame; the first frame of the pair held
//    tick N−1 under label N.
//  - resend: the server ran two ticks before the first frame and none before the
//    second, which repeats tick N (own position and every heading identical) with
//    other SYNC entries. Labels are right; tick N−1 was never sent.
// Identical state means resend, changed state means relabel. Anything else is
// suspect: headings kept, positions not used as anchors, ticks not samples.
function sameState(f0, f1, localId) {
  const prev = new Map(f0.entries.filter((e) => e.angle !== undefined).map((e) => [e.id, e]));
  let common = 0, changed = 0, ownMoved = null;
  for (const e of f1.entries) {
    const p = prev.get(e.id);
    if (!p || e.angle === undefined) continue;
    common++;
    if (e.angle !== p.angle) changed++;
    if (e.id === localId && e.x !== undefined && p.x !== undefined) ownMoved = e.x !== p.x || e.y !== p.y;
  }
  const same = ownMoved === false || (ownMoved === null && common >= 3 && changed === 0);
  const differs = ownMoved === true || changed > 0;
  if (same && !differs) return true;
  if (differs && !same) return false;
  return null;
}

function tickLabels(tails, localId) {
  const sim = tails.map((f) => f.tick);
  const suspect = new Uint8Array(tails.length);
  const stats = { duplicateLabels: 0, relabelled: 0, resent: 0, suspect: 0 };
  for (let k = 1; k < tails.length; k++) {
    if (tails[k].tick !== tails[k - 1].tick) continue;
    stats.duplicateLabels++;
    const same = sameState(tails[k - 1], tails[k], localId);
    if (same === true) { stats.resent++; continue; }
    if (same === false && k >= 2 && tails[k - 1].tick - tails[k - 2].tick === 2) { sim[k - 1]--; stats.relabelled++; continue; }
    suspect[k - 1] = 1; suspect[k] = 1; stats.suspect++;
  }
  return { sim, suspect, stats };
}

function buildSegments(session) {
  const L = session.labelStats || { duplicateLabels: 0, relabelled: 0, resent: 0, suspect: 0 };
  const stats = { frames: session.tails.length, duplicateLabels: L.duplicateLabels, relabelledFrames: L.relabelled, resentFrames: L.resent,
    suspectPairs: L.suspect, tickJumps: 0, lateFrames: 0, missingTicks: 0, updatesForUnknown: 0, duplicateEntries: 0 };
  const segs = [];
  const open = new Map();
  let prevTick = null;
  for (const f of session.tails) {
    const tick = f.simTick ?? f.tick;
    if (prevTick !== null) {
      if (tick < prevTick) stats.lateFrames++;
      else if (tick > prevTick + 1) stats.tickJumps++;
    }
    prevTick = Math.max(prevTick ?? tick, tick);
    const sus = f.suspect === true;
    const touched = new Set();
    for (const e of f.entries) {
      if (e.kind === W.TAIL.CLEAR) {
        const sg = open.get(e.id);
        if (sg) { sg.end = tick; sg.endReason = 'clear'; open.delete(e.id); }
        continue;
      }
      let sg = open.get(e.id);
      if (!sg) {
        if (e.kind === W.TAIL.UPDATE) { stats.updatesForUnknown++; continue; } // the client ignores these too
        sg = newSegment(e, tick);
        open.set(e.id, sg);
        segs.push(sg);
      }
      if (touched.has(e.id)) stats.duplicateEntries++;
      touched.add(e.id);
      const i = tick - sg.start;
      if (sg.n < i) { // ticks never sent: no position, not samples; heading interpolated (exact for a steady turn)
        const k = sg.n - 1, gap = i - sg.n, a0 = sg.a[k], da = normAngle(e.angle - a0);
        for (let j = 1; j <= gap; j++) {
          sg.a.push(a0 + (da * j) / (gap + 1)); sg.boost.push(sg.boost[k]); sg.boostKnown.push(0); sg.px.push(NaN); sg.py.push(NaN);
          sg.food.push(sg.food[k]); sg.r.push(sg.r[k]); sg.seen.push(0);
        }
        sg.n = i; stats.missingTicks += gap;
      }
      // A segment's first position is needed even from a suspect frame.
      const usePos = e.x !== undefined && (!sus || sg.n === 0);
      if (i < sg.n) { // second entry for this tick (resend, late or suspect frame): overwrite
        sg.a[i] = e.angle;
        if (e.kind === W.TAIL.UPDATE) { sg.boost[i] = e.boost ? 1 : 0; sg.boostKnown[i] = 1; }
        if (usePos) { sg.px[i] = e.x; sg.py[i] = e.y; }
        if (sus) { sg.seen[i] = 0; if (i > 0) { sg.px[i] = NaN; sg.py[i] = NaN; } }
        continue;
      }
      const k = sg.n - 1;
      sg.a.push(e.angle);
      sg.boost.push(e.kind === W.TAIL.UPDATE ? (e.boost ? 1 : 0) : (k >= 0 ? sg.boost[k] : 0));
      sg.boostKnown.push(e.kind === W.TAIL.UPDATE ? 1 : 0);
      sg.px.push(usePos ? e.x : NaN);
      sg.py.push(usePos ? e.y : NaN);
      sg.food.push(e.food !== undefined ? e.food : (k >= 0 ? sg.food[k] : 0));
      sg.r.push(e.baseRadius !== undefined ? e.baseRadius : (k >= 0 ? sg.r[k] : 13));
      sg.seen.push(sus ? 0 : 1);
      if (e.name && !sg.name) sg.name = e.name;
      sg.n++;
    }
  }
  for (const sg of segs) if (sg.end === null) sg.end = sg.start + sg.n;
  return { segs, stats };
}

// ---- dead reckoning between position syncs ---------------------------------------
// variant.headingPost: the move into tick i uses heading a[i] (else a[i-1]);
// variant.boostPost: speed from boost[i] (else boost[i-1]).
// Returns positions with the miss at each sync spread linearly back over the
// interval (bridge), the raw misses, and boost flags inferred at syncs whose
// entry carried none (the speed whose final move lands on the sync wins).
function reconstruct(seg, cfg, variant) {
  const n = seg.n, dt = 1 / cfg.tickRate;
  const x = new Float64Array(n).fill(NaN), y = new Float64Array(n).fill(NaN);
  const drift = [];
  const boostFix = [];
  let last = -1;
  for (let i = 0; i < n; i++) {
    const anchored = Number.isFinite(seg.px[i]);
    if (last < 0) {
      if (anchored) { x[i] = seg.px[i]; y[i] = seg.py[i]; last = i; }
      continue;
    }
    const th = variant.headingPost ? seg.a[i] : seg.a[i - 1];
    const jb = variant.boostPost ? i : i - 1;
    let b = seg.boost[jb];
    const step = (bb) => (bb ? cfg.boostSpeed : cfg.baseSpeed) * dt;
    let fx = x[i - 1] + step(b) * Math.cos(th), fy = y[i - 1] + step(b) * Math.sin(th);
    if (!anchored) { x[i] = fx; y[i] = fy; continue; }
    if (!seg.boostKnown[jb]) {
      const ax = x[i - 1] + step(!b) * Math.cos(th), ay = y[i - 1] + step(!b) * Math.sin(th);
      if (Math.hypot(seg.px[i] - ax, seg.py[i] - ay) < Math.hypot(seg.px[i] - fx, seg.py[i] - fy)) {
        b = b ? 0 : 1; fx = ax; fy = ay; boostFix.push({ i: jb, boost: b });
      }
    }
    const ex = seg.px[i] - fx, ey = seg.py[i] - fy;
    const h = seg.a[i];
    drift.push({ ticks: i - last, err: Math.hypot(ex, ey), along: ex * Math.cos(h) + ey * Math.sin(h),
      cross: -ex * Math.sin(h) + ey * Math.cos(h), boostTicks: countBoost(seg, last + 1, i), food: seg.food[i] });
    const L = i - last;
    for (let j = last + 1; j < i; j++) { const w = (j - last) / L; x[j] += ex * w; y[j] += ey * w; }
    x[i] = seg.px[i]; y[i] = seg.py[i];
    last = i;
  }
  return { x, y, drift, boostFix };
}
function countBoost(seg, from, to) { let c = 0; for (let j = from; j <= to; j++) c += seg.boost[j]; return c; }

const VARIANTS = [
  { headingPost: true, boostPost: true }, { headingPost: true, boostPost: false },
  { headingPost: false, boostPost: true }, { headingPost: false, boostPost: false },
];

// Picks the integration variant with the smallest median sync miss, over sync
// intervals of ≥ 5 ticks (our own snake's 1-tick intervals barely discriminate).
// items: [{sg, cfg}] (segments may come from sessions with different cfgs).
function chooseVariant(items) {
  let best = null;
  for (const v of VARIANTS) {
    const errs = [];
    for (const { sg, cfg } of items) for (const d of reconstruct(sg, cfg, v).drift) if (d.ticks >= 5) errs.push(d.err);
    const med = quantile(errs, 0.5);
    if (errs.length && (!best || med < best.median)) best = { variant: v, median: med, n: errs.length };
  }
  return best || { variant: VARIANTS[0], median: NaN, n: 0 };
}

// ---- food state and per-tick context -------------------------------------------------
// Best food target from (x, y): highest value / (distance + 40) within `range`.
function bestFood(foods, x, y, range) {
  let best = null, bestScore = 0;
  const r2 = range * range;
  for (const f of foods.values()) {
    const dx = f.x - x, dy = f.y - y, d2 = dx * dx + dy * dy;
    if (d2 > r2) continue;
    const score = f.value / (Math.sqrt(d2) + 40);
    if (score > bestScore) { bestScore = score; best = f; }
  }
  return best;
}

// Attaches reconstructed positions and context to every segment:
//   sg.x/sg.y      positions; sg.usDist/usBeta: distance and bearing (relative to
//                  the snake's heading) to our head; sg.foodBeta/foodDist: to the
//                  best food target; sg.borderGap: distance to the square border.
function attachContext(session, segs, variant, opts = {}) {
  const cfg = session.cfg;
  const foodRange = opts.foodRange || 300;
  for (const sg of segs) {
    const rc = reconstruct(sg, cfg, variant);
    sg.x = rc.x; sg.y = rc.y; sg.drift = rc.drift;
    for (const f of rc.boostFix) { sg.boost[f.i] = f.boost; sg.boostKnown[f.i] = 1; }
    sg.usDist = new Float64Array(sg.n).fill(NaN); sg.usBeta = new Float64Array(sg.n).fill(NaN);
    sg.foodDist = new Float64Array(sg.n).fill(NaN); sg.foodBeta = new Float64Array(sg.n).fill(NaN);
    sg.foodValue = new Float64Array(sg.n).fill(0);
    sg.borderGap = new Float64Array(sg.n).fill(NaN);
  }
  // our head per tick
  const us = new Map();
  for (const sg of segs) {
    if (sg.id !== session.localId) continue;
    for (let i = 0; i < sg.n; i++) if (Number.isFinite(sg.x[i])) us.set(sg.start + i, { x: sg.x[i], y: sg.y[i], a: sg.a[i] });
  }
  // food and border in record order, sampled at each tails frame
  const foods = new Map();
  const events = [...session.foodEvents.map((e) => ({ ...e, type: 'food' })), ...session.borders.map((b) => ({ ...b, type: 'border' })),
    ...session.tails.map((f) => ({ ord: f.ord, type: 'tick', tick: f.simTick ?? f.tick }))].sort((p, q) => p.ord - q.ord);
  const foodStats = { snapshots: 0, adds: 0, removes: 0, removeUnknown: 0, addDuplicate: 0, maxFoods: 0 };
  const byStart = [...segs].sort((p, q) => p.start - q.start);
  let next = 0;
  const active = [];
  let border = null;
  for (const ev of events) {
    if (ev.type === 'food') {
      if (ev.kind === 'snapshot') { foods.clear(); foodStats.snapshots++; for (const f of ev.foods) foods.set(f.id, f); }
      else {
        for (const id of ev.removes) { if (!foods.delete(id)) foodStats.removeUnknown++; foodStats.removes++; }
        for (const f of ev.adds) { if (foods.has(f.id)) foodStats.addDuplicate++; foods.set(f.id, f); foodStats.adds++; }
      }
      if (foods.size > foodStats.maxFoods) foodStats.maxFoods = foods.size;
      continue;
    }
    if (ev.type === 'border') { border = ev; continue; }
    const tick = ev.tick;
    while (next < byStart.length && byStart[next].start <= tick) active.push(byStart[next++]);
    const half = border ? borderHalfAt(border, tick, cfg) : cfg.worldHalf;
    const u = us.get(tick);
    for (let k = active.length - 1; k >= 0; k--) {
      const sg = active[k];
      const i = tick - sg.start;
      if (i >= sg.n) { active.splice(k, 1); continue; }
      const x = sg.x[i], y = sg.y[i];
      if (!Number.isFinite(x)) continue;
      sg.borderGap[i] = half - Math.max(Math.abs(x), Math.abs(y));
      if (u && sg.id !== session.localId) {
        sg.usDist[i] = Math.hypot(u.x - x, u.y - y);
        sg.usBeta[i] = normAngle(Math.atan2(u.y - y, u.x - x) - sg.a[i]);
      }
      const f = bestFood(foods, x, y, foodRange);
      if (f) {
        sg.foodDist[i] = Math.hypot(f.x - x, f.y - y);
        sg.foodBeta[i] = normAngle(Math.atan2(f.y - y, f.x - x) - sg.a[i]);
        sg.foodValue[i] = f.value;
      }
    }
  }
  return foodStats;
}

// border_state carries its own tick; a pending shrink/grow moves at `speed` u/s
// toward target_half_size.
function borderHalfAt(b, tick, cfg) {
  if (!Number.isFinite(b.half)) return cfg.worldHalf;
  if (!b.speed || !Number.isFinite(b.tick) || !Number.isFinite(b.target)) return b.half;
  const dtSec = Math.max(0, (tick - b.tick) / cfg.tickRate);
  const step = b.speed * dtSec;
  return b.target < b.half ? Math.max(b.target, b.half - step) : Math.min(b.target, b.half + step);
}

// ---- predictors ------------------------------------------------------------------------
// Each predicts the head position H ticks after tick i from data up to i only.
// Speed is held at the current boost state for all of them.
function predict(kind, sg, i, H, cfg, param) {
  const dt = 1 / cfg.tickRate;
  const v = sg.boost[i] ? cfg.boostSpeed : cfg.baseSpeed;
  let x = sg.x[i], y = sg.y[i], th = sg.a[i];
  let w = 0;
  if (kind !== 'straight') {
    w = normAngle(sg.a[i] - sg.a[i - 1]) / dt;
    if (w > cfg.turnRate) w = cfg.turnRate; else if (w < -cfg.turnRate) w = -cfg.turnRate;
  }
  for (let j = 1; j <= H; j++) {
    if (kind === 'damped') w *= Math.exp(-dt / param);
    th += w * dt;
    x += v * dt * Math.cos(th); y += v * dt * Math.sin(th);
  }
  return { x, y, th };
}

const PREDICTORS = [
  { name: 'straight', kind: 'straight' },
  { name: 'constTurn', kind: 'constTurn' },
  { name: 'damped0.15', kind: 'damped', param: 0.15 },
  { name: 'damped0.3', kind: 'damped', param: 0.3 },
  { name: 'damped0.6', kind: 'damped', param: 0.6 },
];

function quantile(arr, q) {
  if (!arr.length) return NaN;
  const s = Float64Array.from(arr).sort();
  const p = (s.length - 1) * q, lo = Math.floor(p), hi = Math.ceil(p);
  return s[lo] + (s[hi] - s[lo]) * (p - lo);
}
const summarize = (arr) => ({ n: arr.length, p50: round1(quantile(arr, 0.5)), p90: round1(quantile(arr, 0.9)), mean: round1(arr.reduce((a, b) => a + b, 0) / (arr.length || 1)) });
const round1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

// Samples: other players' ticks listed by the server (this one and the one
// before), with a known position and H ticks of future in the same segment.
function forEachSample(segs, localId, H, fn) {
  for (const sg of segs) {
    if (sg.id === localId) continue;
    for (let i = 2; i + H < sg.n; i++) {
      if (!sg.seen[i] || !sg.seen[i - 1]) continue;
      if (!Number.isFinite(sg.x[i]) || !Number.isFinite(sg.x[i + H])) continue;
      fn(sg, i);
    }
  }
}

const CONTEXTS = {
  all: () => true,
  nearUs: (sg, i) => sg.usDist[i] < NEAR_US,
  farFromUs: (sg, i) => sg.usDist[i] >= NEAR_US,
  boosting: (sg, i) => sg.boost[i] === 1,
  cruising: (sg, i) => sg.boost[i] === 0,
  nearBorder: (sg, i) => sg.borderGap[i] < 250,
};

function evaluatePredictors(sessionsCtx, horizonsSec) {
  const out = {};
  for (const hs of horizonsSec) {
    const res = {};
    for (const [ctxName, ctxFn] of Object.entries(CONTEXTS)) {
      const errs = Object.fromEntries(PREDICTORS.map((p) => [p.name, []]));
      for (const { session, segs } of sessionsCtx) {
        const H = Math.round(hs * session.cfg.tickRate);
        forEachSample(segs, session.localId, H, (sg, i) => {
          if (!ctxFn(sg, i)) return;
          for (const p of PREDICTORS) {
            const q = predict(p.kind, sg, i, H, session.cfg, p.param);
            errs[p.name].push(Math.hypot(q.x - sg.x[i + H], q.y - sg.y[i + H]));
          }
        });
      }
      res[ctxName] = Object.fromEntries(Object.entries(errs).map(([k, v]) => [k, summarize(v)]));
    }
    out[hs + 's'] = res;
  }
  return out;
}

// ---- behaviour statistics ------------------------------------------------------------------
// Heading change over H ticks, split by whether it turns toward a target bearing.
// Turning "toward" = in the target's direction by more than `minTurn` rad.
function turnToward(beta, dTheta, minTurn) {
  if (!Number.isFinite(beta) || Math.abs(dTheta) < minTurn) return 0;
  return Math.sign(dTheta) === Math.sign(beta) ? 1 : -1;
}

function behaviourStats(sessionsCtx, horizonSec = 0.7) {
  const turnRates = [], dHeadDeg = [];
  let atMax = 0;
  const tally = () => ({ n: 0, toward: 0, away: 0, straight: 0 });
  const add = (t, s) => { t.n++; if (s > 0) t.toward++; else if (s < 0) t.away++; else t.straight++; };
  const toUs = { near: tally(), far: tally() };
  const toFood = { withFood: tally(), richRemains: tally() };
  const headOn = { n: 0, keptCourse: 0 };
  let boostNear = 0, nNear = 0, boostFar = 0, nFar = 0;
  const closingNear = [];
  for (const { session, segs } of sessionsCtx) {
    const cfg = session.cfg, dt = 1 / cfg.tickRate, H = Math.round(horizonSec * cfg.tickRate);
    for (const sg of segs) {
      if (sg.id === session.localId) continue;
      for (let i = 1; i < sg.n; i++) {
        if (!sg.seen[i] || !sg.seen[i - 1]) continue;
        const w = Math.abs(normAngle(sg.a[i] - sg.a[i - 1])) / dt;
        turnRates.push(w * 180 / Math.PI);
        if (w > 0.9 * cfg.turnRate) atMax++;
      }
    }
    forEachSample(segs, session.localId, H, (sg, i) => {
      const dTheta = normAngle(sg.a[i + H] - sg.a[i]);
      dHeadDeg.push(Math.abs(dTheta) * 180 / Math.PI);
      const d = sg.usDist[i];
      if (Number.isFinite(d)) {
        add(d < NEAR_US ? toUs.near : toUs.far, turnToward(sg.usBeta[i], dTheta, 0.15));
        if (d < NEAR_US) {
          nNear++; boostNear += sg.boost[i];
          if (Number.isFinite(sg.usDist[i + H])) closingNear.push((d - sg.usDist[i + H]) / (H * dt));
          // Pointed at us (within 20°): does it hold that course for the horizon?
          if (Math.abs(sg.usBeta[i]) < 0.35) { headOn.n++; if (Math.abs(dTheta) < 0.35) headOn.keptCourse++; }
        } else { nFar++; boostFar += sg.boost[i]; }
      }
      if (Number.isFinite(sg.foodBeta[i])) {
        const s = turnToward(sg.foodBeta[i], dTheta, 0.15);
        add(toFood.withFood, s);
        if (sg.foodValue[i] >= 3) add(toFood.richRemains, s);
      }
    });
  }
  const pct = (t) => ({ n: t.n, towardPct: round1(100 * t.toward / (t.n || 1)), awayPct: round1(100 * t.away / (t.n || 1)), straightPct: round1(100 * t.straight / (t.n || 1)) });
  const share = (arr, lim) => round1(100 * arr.filter((v) => v > lim).length / (arr.length || 1));
  return {
    turnRateDegPerSec: { ...summarize(turnRates), p99: round1(quantile(turnRates, 0.99)), atMaxPct: round1(100 * atMax / (turnRates.length || 1)) },
    headingChangeOverHorizon: { horizonSec, ...summarize(dHeadDeg), over45Pct: share(dHeadDeg, 45), over90Pct: share(dHeadDeg, 90), over135Pct: share(dHeadDeg, 135) },
    towardUs: { near: pct(toUs.near), far: pct(toUs.far), headOnNear: { n: headOn.n, keptCoursePct: round1(100 * headOn.keptCourse / (headOn.n || 1)) } },
    towardFood: { withFood: pct(toFood.withFood), richRemains: pct(toFood.richRemains) },
    boostPct: { nearUs: round1(100 * boostNear / (nNear || 1)), farFromUs: round1(100 * boostFar / (nFar || 1)) },
    closingSpeedNearUs: summarize(closingNear),
  };
}

// Our own snake has a position every tick: measured speed by boost state.
function ownPhysics(sessionsCtx) {
  const cruise = [], boost = [];
  for (const { session, segs } of sessionsCtx) {
    const dt = 1 / session.cfg.tickRate;
    for (const sg of segs) {
      if (sg.id !== session.localId) continue;
      for (let i = 1; i < sg.n; i++) {
        if (!Number.isFinite(sg.px[i]) || !Number.isFinite(sg.px[i - 1])) continue;
        const v = Math.hypot(sg.px[i] - sg.px[i - 1], sg.py[i] - sg.py[i - 1]) / dt;
        if (v > 600) continue; // respawn jump
        if (sg.boost[i] && sg.boost[i - 1]) boost.push(v);
        else if (!sg.boost[i] && !sg.boost[i - 1]) cruise.push(v);
      }
    }
  }
  return { cruiseSpeed: summarize(cruise), boostSpeed: summarize(boost) };
}

// Effective maximum turn rate vs baseRadius, per boost state. Players steer
// bang-bang much of the time, so the 98th percentile of per-tick rates in each
// 0.25-radius bin sits on the server's limit. Least-squares line through the
// bins: omegaMax(r) = a + b·r (rad/s), valid over [rMin, rMax].
function turnRateFit(sessionsCtx, opts = {}) {
  const binW = 0.25, minN = opts.minBinSamples || 40;
  const bins = [new Map(), new Map()];
  for (const { session, segs } of sessionsCtx) {
    const tr = session.cfg.tickRate;
    for (const sg of segs) {
      for (let i = 1; i < sg.n; i++) {
        if (!sg.seen[i] || !sg.seen[i - 1] || sg.boost[i] !== sg.boost[i - 1]) continue;
        const w = Math.abs(normAngle(sg.a[i] - sg.a[i - 1])) * tr;
        const k = Math.floor(sg.r[i] / binW);
        const m = bins[sg.boost[i]];
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(w);
      }
    }
  }
  const fit = (m) => {
    const pts = [];
    for (const [k, ws] of m) if (ws.length >= minN) pts.push({ r: (k + 0.5) * binW, w: quantile(ws, 0.98), n: ws.length });
    if (pts.length < 2) return null;
    let sw = 0, sr = 0, sww = 0, srr = 0, srw = 0;
    for (const p of pts) { sw += 1; sr += p.r; sww += p.w; srr += p.r * p.r; srw += p.r * p.w; }
    const b = (sw * srw - sr * sww) / (sw * srr - sr * sr);
    const a = (sww - b * sr) / sw;
    const maxResidPct = Math.max(...pts.map((p) => Math.abs(a + b * p.r - p.w) / p.w * 100));
    return { a: +a.toFixed(4), b: +b.toFixed(5), rMin: Math.min(...pts.map((p) => p.r)), rMax: Math.max(...pts.map((p) => p.r)),
      bins: pts.length, maxResidualPct: +maxResidPct.toFixed(2) };
  };
  const cruise = fit(bins[0]), boost = fit(bins[1]);
  // boost/cruise ratio on radius bins both states cover
  const ratios = [];
  for (const [k, ws] of bins[1]) {
    const wc = bins[0].get(k);
    if (ws.length >= minN && wc && wc.length >= minN) ratios.push(quantile(ws, 0.98) / quantile(wc, 0.98));
  }
  return { cruise, boost, boostRatio: ratios.length ? +quantile(ratios, 0.5).toFixed(4) : null, boostRatioBins: ratios.length };
}

// One-call pipeline for a list of capture record arrays.
// Returns {summary, sessionsCtx}; sessionsCtx holds the tracks for further use.
function analyzeCaptures(recordLists, opts = {}) {
  const sessionsCtx = [];
  const decode = { tails: [0, 0], foods: [0, 0], kill: [0, 0], minimap: [0, 0], input: [0, 0] };
  const tracksStats = { frames: 0, duplicateLabels: 0, relabelledFrames: 0, resentFrames: 0, suspectPairs: 0,
    tickJumps: 0, lateFrames: 0, missingTicks: 0, updatesForUnknown: 0, duplicateEntries: 0 };
  const food = { snapshots: 0, adds: 0, removes: 0, removeUnknown: 0, addDuplicate: 0, maxFoods: 0 };
  let minimapTrailing = 0;
  for (const records of recordLists) {
    for (const session of splitSessions(records)) {
      for (const k of Object.keys(decode)) { decode[k][0] += session.decode[k][0]; decode[k][1] += session.decode[k][1]; }
      minimapTrailing += session.minimapTrailing;
      const { segs, stats } = buildSegments(session);
      for (const k of Object.keys(tracksStats)) tracksStats[k] += stats[k];
      sessionsCtx.push({ session, segs });
    }
  }
  // One integration variant for all sessions, chosen on the pooled sync misses.
  const best = chooseVariant(sessionsCtx.flatMap(({ session, segs }) => segs.map((sg) => ({ sg, cfg: session.cfg }))));
  const variant = best.variant;
  for (const { session, segs } of sessionsCtx) {
    const fst = attachContext(session, segs, variant, opts);
    for (const k of Object.keys(food)) food[k] = k === 'maxFoods' ? Math.max(food[k], fst[k]) : food[k] + fst[k];
  }
  // dataset size and sync-miss diagnostics (other players only)
  let snakeTicks = 0, segCount = 0;
  const ids = new Set();
  const drift = { cruise: [], boost: [], alongCruise: [], alongBoost: [], cross: [] };
  for (const { session, segs } of sessionsCtx) {
    for (const sg of segs) {
      if (sg.id === session.localId) continue;
      segCount++; snakeTicks += sg.n; ids.add(sg.id);
      for (const d of sg.drift) {
        if (d.ticks < 5 || d.ticks > 15) continue;
        if (d.boostTicks === 0) { drift.cruise.push(d.err); drift.alongCruise.push(d.along / d.ticks); }
        else if (d.boostTicks === d.ticks) { drift.boost.push(d.err); drift.alongBoost.push(d.along / d.ticks); }
        drift.cross.push(Math.abs(d.cross));
      }
    }
  }
  const tickRate = sessionsCtx[0] ? sessionsCtx[0].session.cfg.tickRate : 20;
  const summary = {
    sessions: sessionsCtx.length,
    decode, minimapTrailingBytes: minimapTrailing, tracks: tracksStats, food,
    dataset: { otherPlayers: ids.size, segments: segCount, snakeSeconds: round1(snakeTicks / tickRate) },
    motionModel: {
      variant, syncMissMedian: round1(best.median),
      syncMissCruise: summarize(drift.cruise), syncMissBoost: summarize(drift.boost),
      // median along-track miss per tick × tick rate = speed error in u/s (+ = faster than cfg)
      speedErrorCruise: round1(quantile(drift.alongCruise, 0.5) * tickRate), speedErrorBoost: round1(quantile(drift.alongBoost, 0.5) * tickRate),
      crossTrack: summarize(drift.cross),
    },
    ownPhysics: ownPhysics(sessionsCtx),
    turnRate: turnRateFit(sessionsCtx),
    predictors: evaluatePredictors(sessionsCtx, opts.horizons || [0.35, 0.7, 1.0]),
    behaviour: behaviourStats(sessionsCtx, 0.7),
  };
  return { summary, sessionsCtx };
}

module.exports = {
  normAngle, readCfg, splitSessions, tickLabels, buildSegments, reconstruct, chooseVariant, attachContext, borderHalfAt,
  bestFood, predict, PREDICTORS, quantile, evaluatePredictors, behaviourStats, ownPhysics, turnRateFit, analyzeCaptures, turnToward,
};
