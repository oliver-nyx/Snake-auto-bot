// Death forensics from wire captures: for every death of our snake, the server's
// view of its last seconds. Positions and headings come from the server's 'T'
// frames (tick time base), inputs from our own outgoing 0x49 frames, the killer
// from the 'K' frame. Independent of the bot's own view (deathTraces).
//
//   node scripts/deaths.js [capture …]     default: every live-out/captures/*.jsonl.gz
//   SEC=4 (seconds before death)  STEP=2 (ticks per printed row)  JSON=out.json
//
// Body distance: an enemy's body is the trail of its own head positions, the last
// bodyLen(food) units of it (≈ 50 u at food 10, ≈ 400 u at food 280: PROTOCOL.md).
// Trails start when the snake came into view, so a body seen only partly is short.
'use strict';

const fs = require('fs');
const path = require('path');
const { readCapture } = require('./lib/capture');
const T = require('./lib/tracks');

const SEC = +(process.env.SEC || 4);
const STEP = +(process.env.STEP || 2);
const DEG = 180 / Math.PI;
const bodyLen = (food) => 50 + 1.3 * Math.max(0, food - 10);

function trailDist(sg, i, x, y) {
  const L = bodyLen(sg.food[i] || 10);
  let len = 0, best = Infinity;
  for (let j = i; j > 0; j--) {
    const ax = sg.x[j], ay = sg.y[j], bx = sg.x[j - 1], by = sg.y[j - 1];
    if (!Number.isFinite(ax) || !Number.isFinite(bx)) break;
    const abx = bx - ax, aby = by - ay, l2 = abx * abx + aby * aby;
    let t = l2 > 0 ? ((x - ax) * abx + (y - ay) * aby) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(x - ax - abx * t, y - ay - aby * t);
    if (d < best) best = d;
    len += Math.sqrt(l2);
    if (len > L) break;
  }
  return best;
}

function at(sg, tick) {
  const i = tick - sg.start;
  return i >= 0 && i < sg.n && Number.isFinite(sg.x[i]) ? i : -1;
}

function analyzeSession(session, segs, file) {
  const me = segs.filter((s) => s.id === session.localId);
  if (!me.length) return [];
  const deaths = session.kills.filter((k) => k.victimId === session.localId);
  const out = [];
  for (const k of deaths) {
    const sg = me.find((s) => k.tick >= s.start && k.tick <= s.start + s.n + 2) || me[me.length - 1];
    const lastI = Math.min(sg.n - 1, k.tick - sg.start);
    const tickRate = session.cfg.tickRate;
    const killer = k.killerId ? segs.filter((s) => s.id === k.killerId).find((s) => at(s, sg.start + lastI) >= 0 || at(s, sg.start + lastI - 1) >= 0) : null;
    // Clock alignment. A 'T' frame for server time S is received at t ≥ S + C,
    // with C = min(t − S) (fastest delivery). Arrival delay = t − S − C shows
    // receive stalls (frames bunched late). An input sent at harness time ts has
    // reached the server by server time S when ts ≤ S + C − UP (UP: one-way up,
    // taken as half the best round trip, 25 ms here).
    let C = Infinity;
    for (const f of session.tails) if (f.serverTime && f.t - f.serverTime < C) C = f.t - f.serverTime;
    const srvT = new Map(), lateMs = new Map();
    for (const f of session.tails) {
      const tick = f.simTick ?? f.tick;
      if (!srvT.has(tick)) { srvT.set(tick, f.serverTime); lateMs.set(tick, Math.round(f.t - f.serverTime - C)); }
    }
    const UP = 25;
    const inputs = session.inputs;
    const inputBefore = (t) => { let r = null; for (const inp of inputs) { if (inp.t <= t) r = inp; else break; } return r; };
    // largest gap between consecutive inputs sent in a window (client input stalls)
    const sendGap = (t0, t1) => { let prev = null, g = 0; for (const inp of inputs) { if (inp.t < t0) { prev = inp.t; continue; } if (inp.t > t1) break; if (prev !== null) g = Math.max(g, inp.t - prev); prev = inp.t; } return g; };
    const rows = [];
    const from = Math.max(0, lastI - Math.round(SEC * tickRate));
    for (let i = from; i <= lastI; i++) {
      if ((lastI - i) % STEP !== 0) continue;
      const tick = sg.start + i;
      if (!Number.isFinite(sg.x[i])) continue;
      const x = sg.x[i], y = sg.y[i];
      const S = srvT.get(tick);
      const inp = S !== undefined && Number.isFinite(C) ? inputBefore(S + C - UP) : null;
      const row = {
        dt: +((i - lastI) / tickRate).toFixed(2), x: Math.round(x), y: Math.round(y),
        a: Math.round(sg.a[i] * DEG), b: sg.boost[i], food: sg.food[i], gap: Math.round(sg.borderGap[i]),
        cmd: inp ? Math.round(inp.dir * DEG) : null, cmdB: inp ? (inp.boost ? 1 : 0) : null,
        late: lateMs.get(tick) ?? null,
        sendGap: S !== undefined ? Math.round(sendGap(S + C - UP - 50 * STEP, S + C - UP)) : null,
      };
      // nearest threats: every visible snake by min(head, body) distance
      const near = [];
      for (const o of segs) {
        if (o.id === session.localId) continue;
        const j = at(o, tick);
        if (j < 0) continue;
        const dh = Math.hypot(o.x[j] - x, o.y[j] - y);
        if (dh > 600) continue;
        const db = trailDist(o, j, x, y);
        // bearing of us from its head relative to its heading (0 = we are dead ahead)
        const bear = T.normAngle(Math.atan2(y - o.y[j], x - o.x[j]) - o.a[j]);
        near.push({ name: (o.name || o.id).slice(0, 12), id: o.id, dh: Math.round(dh), db: Number.isFinite(db) ? Math.round(db) : null,
          ea: Math.round(o.a[j] * DEG), eb: o.boost[j], ef: o.food[j], bear: Math.round(bear * DEG) });
      }
      near.sort((p, q) => Math.min(p.dh, p.db ?? 1e9) - Math.min(q.dh, q.db ?? 1e9));
      row.near = near.slice(0, 3);
      rows.push(row);
    }
    // first moment the killer was within 400 u of our head, and its approach
    let firstSeen = null;
    if (killer) {
      for (let i = 0; i <= lastI; i++) {
        const j = at(killer, sg.start + i);
        if (j < 0 || !Number.isFinite(sg.x[i])) continue;
        if (Math.hypot(killer.x[j] - sg.x[i], killer.y[j] - sg.y[i]) < 400) { firstSeen = +((i - lastI) / tickRate).toFixed(2); break; }
      }
    }
    const lifeSec = +((lastI + 1) / tickRate).toFixed(1);
    out.push({
      file: path.basename(file), conn: session.conn, lifeSec, peakFood: sg.food.slice(0, lastI + 1).reduce((m, v) => (v > m ? v : m), -Infinity),
      killer: k.killerName || (k.killerId ? k.killerId : '(border)'), killerFood: killer ? killer.food[Math.max(0, at(killer, sg.start + lastI))] : null,
      at: [Math.round(k.x), Math.round(k.y)], killerWithin400At: firstSeen, rows,
    });
  }
  return out;
}

function main() {
  const dir = path.join(__dirname, '..', 'live-out', 'captures');
  const files = process.argv.slice(2).length ? process.argv.slice(2)
    : fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl.gz')).sort().map((f) => path.join(dir, f));
  const all = [];
  for (const file of files) {
    const { records } = readCapture(file);
    const { sessionsCtx } = T.analyzeCaptures([records]);
    for (const { session, segs } of sessionsCtx) all.push(...analyzeSession(session, segs, file));
  }
  for (const d of all) {
    console.log(`\n=== ${d.file} c${d.conn}  life ${d.lifeSec}s  peak ${d.peakFood}  killer ${d.killer}${d.killerFood != null ? ` (food ${d.killerFood})` : ''}  at ${d.at}  killer<400u from ${d.killerWithin400At ?? '—'}s`);
    console.log('   dt     x     y    a  b food gap   cmd cB  late sendGap | nearest: name dHead dBody heading boost food bearing-of-us');
    for (const r of d.rows) {
      const n = r.near.map((e) => `${e.name} h${e.dh} b${e.db ?? '-'} ${e.ea}°${e.eb ? 'B' : ''} f${e.ef} β${e.bear}`).join(' | ');
      console.log(`${String(r.dt).padStart(6)} ${String(r.x).padStart(5)} ${String(r.y).padStart(5)} ${String(r.a).padStart(4)} ${r.b} ${String(r.food).padStart(4)} ${String(r.gap).padStart(3)} ${String(r.cmd ?? '-').padStart(5)} ${r.cmdB ?? '-'} ${String(r.late ?? '-').padStart(5)} ${String(r.sendGap ?? '-').padStart(6)} | ${n}`);
    }
  }
  console.log(`\n${all.length} deaths`);
  if (process.env.JSON) fs.writeFileSync(process.env.JSON, JSON.stringify(all, null, 1));
}

if (require.main === module) main();
module.exports = { analyzeSession, trailDist, bodyLen };
