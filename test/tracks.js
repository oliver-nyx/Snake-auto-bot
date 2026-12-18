// Offline checks for scripts/lib/tracks.js on a synthetic session generated with
// the server's motion rule (turn, then move at the speed of the tick's boost flag).
const T = require('../scripts/lib/tracks');

let fail = 0;
const ok = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === undefined ? '' : '   got: ' + JSON.stringify(extra))); if (!cond) fail++; };

const CFG = { tick_rate: 20, base_speed: 138.516, boost_speed: 271.796, turn_rate: 6.09, world_half_size: 3000 };
const DT = 1 / CFG.tick_rate;
const TRUE_FIT = { a: 7.4679, b: -0.14171 }; // cruise ω_max(r) used to generate turning snakes

// ---- frame encoding (layout as in scripts/lib/legacy-wire.js) ----------------------
class Wr {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 255); return this; }
  u16(v) { this.b.push(v & 255, (v >> 8) & 255); return this; }
  f32(v) { const d = Buffer.alloc(4); d.writeFloatLE(v); this.b.push(...d); return this; }
  varint(v) { do { let b = v % 128; v = Math.floor(v / 128); if (v > 0) b |= 128; this.b.push(b); } while (v > 0); return this; }
  id(s) { this.u8(s.length); for (const ch of s) this.b.push(ch.charCodeAt(0)); return this; }
}
const angU16 = (a) => { let t = a % (2 * Math.PI); if (t < 0) t += 2 * Math.PI; return Math.round((t / (2 * Math.PI)) * 65536) % 65536; };
function tailsFrame(seq, tick, entries) {
  const w = new Wr().u8(84).u8(4).varint(seq).varint(1e12 + tick * 50).varint(tick).varint(entries.length);
  for (const e of entries) {
    w.u8(e.kind).id(e.id);
    if (e.kind === 1) {
      w.u16(angU16(e.a)).f32(e.x).f32(e.y).varint(e.food).u8(0).u8(0).f32(e.r).varint(1).f32(e.x).f32(e.y).u8(0);
    } else if (e.kind === 2) {
      w.u16(angU16(e.a)).u8((e.boost ? 1 : 0) | (e.pos ? 2 : 0));
      if (e.pos) w.f32(e.x).f32(e.y);
    } else if (e.kind === 4) {
      w.u16(angU16(e.a)).f32(e.x).f32(e.y).varint(e.food).u8(0).f32(e.r);
    }
  }
  return Buffer.from(w.b).toString('base64');
}

// ---- synthetic session ---------------------------------------------------------------
// me: straight east, position every tick. 'circ': cruise circle at 3 rad/s, then
// boosts at 2 rad/s for ticks 60–79. 's13'…'s17': radii 13–17 turning at their
// cruise limit, alternating direction every 15 ticks.
const START = 5000, N = 101;
const snakes = [
  { id: 'me', x: 0, y: 0, a: 0, r: 13.2, food: 20, w: () => 0, boost: () => false, ownPos: true },
  { id: 'circ', x: 300, y: 100, a: Math.PI, r: 13.2, food: 30, w: (k) => (k >= 60 && k < 80 ? 2 : 3), boost: (k) => k >= 60 && k < 80 },
];
for (const r of [13.1, 14.1, 15.1, 16.1, 17.1]) {
  const wMax = TRUE_FIT.a + TRUE_FIT.b * r;
  snakes.push({ id: 's' + Math.round(r), x: -1000 + r * 40, y: 800, a: 0, r, food: 50, w: (k) => (Math.floor(k / 15) % 2 ? -wMax : wMax), boost: () => false });
}
const truth = new Map(snakes.map((s) => [s.id, []]));
const frameEntries = [];
for (let k = 0; k < N; k++) {
  const entries = [];
  for (const s of snakes) {
    if (k > 0) { // server tick: turn, then move with this tick's boost state
      s.a += s.w(k) * DT;
      const v = s.boost(k) ? CFG.boost_speed : CFG.base_speed;
      s.x += v * DT * Math.cos(s.a); s.y += v * DT * Math.sin(s.a);
    }
    truth.get(s.id).push({ x: s.x, y: s.y, a: s.a });
    if (k === 0) entries.push({ kind: 1, id: s.id, a: s.a, x: s.x, y: s.y, food: s.food, r: s.r });
    else if (s.ownPos) entries.push({ kind: 2, id: s.id, a: s.a, boost: s.boost(k), pos: true, x: s.x, y: s.y });
    else if (k % 10 === 0) entries.push({ kind: 4, id: s.id, a: s.a, x: s.x, y: s.y, food: s.food, r: s.r });
    else entries.push({ kind: 2, id: s.id, a: s.a, boost: s.boost(k), pos: false });
  }
  frameEntries.push(entries);
}
const frame = (seq, label, entries) => ({ t: 1000 + seq * 50, c: 0, d: 'r', b: tailsFrame(seq, START + label, entries) });
const withWelcome = (frames) => [{ k: 'meta', v: 1 }, { t: 0, c: 0, d: 'r', j: JSON.stringify({ type: 'welcome', id: 'me', cfg: CFG }) }, ...frames];
const makeRecords = (labelOf) => withWelcome(frameEntries.map((entries, k) => frame(k, labelOf(k), entries)));
const records = makeRecords((k) => k);

const sessions = T.splitSessions(records);
ok('R1 one session, welcome cfg read', sessions.length === 1 && sessions[0].localId === 'me' && sessions[0].cfg.baseSpeed === 138.516);
const { segs, stats } = T.buildSegments(sessions[0]);
ok('R2 one segment per snake, no gaps', segs.length === snakes.length && stats.tickJumps === 0 && stats.missingTicks === 0 && segs.every((s) => s.n === N), { n: segs.length, stats });
const items = segs.map((sg) => ({ sg, cfg: sessions[0].cfg }));
const best = T.chooseVariant(items);
ok('R3 variant chosen: heading after the turn, boost of the arriving tick', best.variant.headingPost && best.variant.boostPost && best.median < 0.01, best);
const wrong = [];
for (const it of items) for (const d of T.reconstruct(it.sg, it.cfg, { headingPost: false, boostPost: true }).drift) if (d.ticks >= 5) wrong.push(d.err);
ok('R4 the wrong integration order misses by units', T.quantile(wrong, 0.5) > 1, T.quantile(wrong, 0.5));

T.attachContext(sessions[0], segs, best.variant);
const circ = segs.find((s) => s.id === 'circ');
let maxErr = 0;
for (let k = 0; k < N; k++) { const p = truth.get('circ')[k]; maxErr = Math.max(maxErr, Math.hypot(circ.x[k] - p.x, circ.y[k] - p.y)); }
ok('R5 reconstructed track matches the true path between syncs', maxErr < 0.05, maxErr);
const me50 = truth.get('me')[50], c50 = truth.get('circ')[50];
ok('R6 distance to our head', Math.abs(circ.usDist[50] - Math.hypot(me50.x - c50.x, me50.y - c50.y)) < 0.05, [circ.usDist[50]]);

// predictors on the cruise circle (ticks 20 → 34) and the boost arc (62 → 76)
const cfg = sessions[0].cfg;
const err = (kind, i, H) => { const q = T.predict(kind, circ, i, H, cfg); const p = truth.get('circ')[i + H]; return Math.hypot(q.x - p.x, q.y - p.y); };
ok('R7 constant-turn predictor is exact on a constant-turn arc', err('constTurn', 20, 14) < 0.5 && err('constTurn', 62, 14) < 1, [err('constTurn', 20, 14), err('constTurn', 62, 14)]);
ok('R8 straight predictor misses a turning snake', err('straight', 20, 14) > 20, err('straight', 20, 14));

// turn-rate fit recovers the generating line
const fit = T.turnRateFit([{ session: sessions[0], segs }], { minBinSamples: 40 });
ok('R9 turn-rate fit recovers ω_max(r)', fit.cruise && Math.abs(fit.cruise.a - TRUE_FIT.a) < 0.05 && Math.abs(fit.cruise.b - TRUE_FIT.b) < 0.004, fit.cruise);

// pure helpers
ok('R10 turnToward: same side / opposite / below threshold', T.turnToward(0.5, 0.3, 0.15) === 1 && T.turnToward(0.5, -0.3, 0.15) === -1 && T.turnToward(0.5, 0.1, 0.15) === 0);
const b = { half: 1300, target: 1200, speed: 10, tick: 0 };
ok('R11 border projection: 1 s of a 10 u/s shrink, then clamped at target', T.borderHalfAt(b, 20, cfg) === 1290 && T.borderHalfAt(b, 400, cfg) === 1200);
const foods = new Map([[1, { id: 1, x: 100, y: 0, value: 1 }], [2, { id: 2, x: 200, y: 0, value: 3 }], [3, { id: 3, x: 400, y: 0, value: 3 }]]);
ok('R12 best food: value over distance, within range', T.bestFood(foods, 0, 0, 300).id === 2);

// ---- tick-label glitches, as the live server produced them (docs/PROTOCOL.md) --------------
function runGlitch(recs) {
  const s = T.splitSessions(recs)[0];
  const g = T.buildSegments(s);
  T.attachContext(s, g.segs, best.variant);
  let maxErr = 0;
  for (const sg of g.segs) {
    for (let i = 0; i < sg.n; i++) {
      const p = truth.get(sg.id)[sg.start - START + i];
      maxErr = Math.max(maxErr, Math.hypot(sg.x[i] - p.x, sg.y[i] - p.y));
    }
  }
  return { stats: g.stats, circ: g.segs.find((q) => q.id === 'circ'), maxErr };
}
const allSeen = (sg) => sg.seen.every((v) => v === 1);

// relabel: one physics tick per frame, but tick 40's frame (with syncs) is labelled 41
{
  const g = runGlitch(makeRecords((k) => (k === 40 ? 41 : k)));
  ok('R13 relabel: the first frame of the pair is moved back to tick 40',
    g.stats.duplicateLabels === 1 && g.stats.relabelledFrames === 1 && g.stats.resentFrames === 0 && g.stats.suspectPairs === 0 && g.stats.tickJumps === 0 && g.stats.missingTicks === 0, g.stats);
  ok('R14 relabel: its syncs stay anchors and every tick a sample', Number.isFinite(g.circ.px[40]) && allSeen(g.circ), { px40: g.circ.px[40] });
  ok('R15 relabel: all tracks exact', g.maxErr < 0.05, g.maxErr);
}

// resend: no frame for tick 37 (two physics ticks before 38's frame), then tick 38 sent
// again: same headings and own position, SYNC entries for other snakes
{
  const snakeOf = (id) => snakes.find((s) => s.id === id);
  const resent = frameEntries[38].map((e) => (e.id === 'circ' || e.id === 's13'
    ? { kind: 4, id: e.id, a: e.a, x: truth.get(e.id)[38].x, y: truth.get(e.id)[38].y, food: snakeOf(e.id).food, r: snakeOf(e.id).r } : e));
  const frames = [];
  let seq = 0;
  for (let k = 0; k < N; k++) {
    if (k === 37) continue;
    frames.push(frame(seq++, k, frameEntries[k]));
    if (k === 38) frames.push(frame(seq++, 38, resent));
  }
  const g = runGlitch(withWelcome(frames));
  ok('R16 resend: labels kept, tick 37 counted as never sent',
    g.stats.duplicateLabels === 1 && g.stats.resentFrames === 1 && g.stats.relabelledFrames === 0 && g.stats.suspectPairs === 0 && g.stats.tickJumps === 1 && g.stats.missingTicks === snakes.length, g.stats);
  ok('R17 resend: its syncs are anchors; the unsent tick is not a sample',
    Number.isFinite(g.circ.px[38]) && !Number.isFinite(g.circ.px[37]) && g.circ.seen[37] === 0 && g.circ.seen[38] === 1, { px: [g.circ.px[37], g.circ.px[38]], seen: [g.circ.seen[37], g.circ.seen[38]] });
  ok('R18 resend: interpolated heading keeps steady turns exact over the unsent tick', g.maxErr < 0.05, g.maxErr);
}

// any other duplicate label (here: no skipped label before it) is suspect
{
  const g = runGlitch(makeRecords((k) => (k === 41 ? 40 : k)));
  ok('R19 suspect: pair flagged, its syncs not used, its ticks not samples',
    g.stats.suspectPairs === 1 && g.stats.relabelledFrames === 0 && g.stats.resentFrames === 0 && !Number.isFinite(g.circ.px[40]) && g.circ.seen[40] === 0, g.stats);
  ok('R20 suspect: tracks stay within a tick of turning (< 3 u)', g.maxErr < 3, g.maxErr);
}

console.log(fail ? `${fail} FAILED` : 'ALL PASS');
process.exit(fail ? 1 : 0);
