// Live test in the 1win demo (legacy v1 server: JSON welcome + binary 'T' tails).
// Server-authoritative heading is decoded from the wire in Node, independent of the page.
// Every game-socket frame is also captured losslessly to live-out/captures/ for
// offline analysis (scripts/tracks.js).
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const wire = require('./lib/legacy-wire');
const { openCapture, socketLabel } = require('./lib/capture');

const OUT = path.join(__dirname, '..', 'live-out');
fs.mkdirSync(OUT, { recursive: true });
// BOT=<file> injects another build (A/B runs); the default is the one npm run live just built.
const BOT = fs.readFileSync(process.env.BOT || path.join(__dirname, '..', 'dist', 'bot-iife.js'), 'utf8');
const BOT_VERSION = (BOT.match(/BOT_VERSION = '([^']+)'/) || [])[1] || null;
// VIDEO=1 records the page, bot HUD included, to live-out/video/run-<UTC time>.webm
// (Playwright's ffmpeg build). report.video.offsetS maps run time to video time.
const VIDEO_DIR = process.env.VIDEO ? path.join(OUT, 'video') : null;
// Playwright 1.66 encodes VP9 on one thread and queues frames without backpressure.
// At 1600×900 and 25 fps this machine encoded at about half real time
// (run-20261218-104258), and closing the page waited about 290 s for the queue.
const VIDEO_FPS = +(process.env.VIDEO_FPS || 12);
const TARGET_URL = 'https://1win.com/casino/play/v_viperroyale:viperroyale';
const DURATION_MS = +(process.argv[2] || 240000);
const INIT = `if (/(^|\\.)viperroyale\\.com$/.test(location.hostname)) {\n${BOT}\n}`;
const TWO_PI = Math.PI * 2;
const norm = (a) => { while (a > Math.PI) a -= TWO_PI; while (a < -Math.PI) a += TWO_PI; return a; };
const isVr = (u) => { try { return /(^|\.)viperroyale\.com$/.test(new URL(u).hostname); } catch { return false; } };

// ---------------- wire decoding --------------------------------------------
let runOver = false;    // set when the run's time is up: later frames are not part of it
let conn = -1;          // connection index (one per game WebSocket)
const lives = [];       // {conn, localId, t}
const wireIn = [];      // {t, conn, seq, dir, boost}
const server = [];      // {t, conn, angle, x, y, kind}
const events = [];
let localId = null;
const decodeErrors = { tails: 0, kill: 0 };

function onTails(u8, t) {
  const f = wire.decodeTails(u8);
  if (!f) return;
  if (!f.exact) decodeErrors.tails++;
  for (const e of f.entries) {
    if (e.id !== localId) continue;
    if (e.kind === wire.TAIL.CLEAR) events.push({ t, ev: 'CLEAR_SELF' });
    else server.push({ t, conn, kind: e.kind, angle: e.angle, x: e.x ?? null, y: e.y ?? null });
  }
}

const kills = [];       // {t, conn, victim, victimName, killer, killerName, x, y}
function onKill(u8, t) {
  const k = wire.decodeKill(u8);
  if (!k) return;
  if (!k.exact) decodeErrors.kill++;
  kills.push({ t, conn, victim: k.victimId, victimName: k.victimName, killer: k.killerId, killerName: k.killerName, x: Math.round(k.x), y: Math.round(k.y) });
}

// Per-connection gaps between consecutive frames (stalls), to tell network
// stalls (recv) from client stalls (sent input stops with the render loop).
const gaps = { recv: [], sent: [] };
const lastAt = { recv: new Map(), sent: new Map() };
function noteGap(kind, t) {
  const prev = lastAt[kind].get(conn);
  if (prev !== undefined && t - prev > 250) gaps[kind].push({ t, conn, gapMs: t - prev });
  lastAt[kind].set(conn, t);
}

function onSent(payload) {
  if (typeof payload === 'string') return;
  const inp = payload[0] === wire.OP.INPUT ? wire.decodeInput(payload) : null;
  if (!inp) return;
  noteGap('sent', Date.now());
  wireIn.push({ t: Date.now(), conn, seq: inp.seq, dir: inp.dir, boost: inp.boost ? 1 : 0 });
}

function onRecv(payload) {
  const t = Date.now();
  if (typeof payload === 'string') {
    let j; try { j = JSON.parse(payload); } catch { return; }
    if (j.type === 'client_message' && j.data) j = j.data;
    if (j.type === 'welcome') { localId = j.id; lives.push({ conn, localId, t }); events.push({ t, ev: 'WELCOME', localId, mapHalf: j.cfg && j.cfg.world_half_size }); }
    else if (j.type === 'border_state' && !events.some((e) => e.ev === 'BORDER_SAMPLE')) events.push({ t, ev: 'BORDER_SAMPLE', msg: j });
    return;
  }
  noteGap('recv', t);
  if (payload[0] === wire.OP.TAILS) onTails(payload, t);
  else if (payload[0] === wire.OP.KILL) onKill(payload, t);
}

// ---------------- in-page: record the client's pre-patch direction --------
const INSTRUMENT = () => {
  if (window.__vrLT || !window.__vrPatchOutgoing || !window.__vrBot) return !!window.__vrLT;
  window.__vrLT = { rows: [] };
  const orig = window.__vrPatchOutgoing;
  window.__vrPatchOutgoing = function (data) {
    let seq = null, pre = null, preMag = null;
    try {
      const u8 = data instanceof ArrayBuffer ? new Uint8Array(data)
        : (ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null);
      if (u8 && u8[0] === 73) {
        let o = 1, s = 0, r = 0;
        for (;;) { const b = u8[o++]; r += (b & 127) * 2 ** s; if (!(b & 128)) break; s += 7; }
        seq = r;
        const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        const dx = dv.getInt16(o, true), dy = dv.getInt16(o + 2, true);
        pre = Math.atan2(dy, dx); preMag = Math.hypot(dx, dy) / 32767;
      }
    } catch (_) {}
    const injected = window.__vrBot.world.botInjecting;
    const out = orig(data);
    if (seq !== null) {
      const W = window.__vrBot.world;
      window.__vrLT.rows.push({ t: Date.now(), seq, pre, preMag, injected,
        desired: W.desiredValid ? Math.atan2(W.desiredDy, W.desiredDx) : null });
      if (window.__vrLT.rows.length > 50000) window.__vrLT.rows.shift();
    }
    return out;
  };
  return true;
};

// 1win's "You're in demo mode" prompt covers the middle of the page, where the
// camera keeps our snake. "Stay in demo" closes it and keeps the session in demo.
async function dismissDemoPrompt(page) {
  const btn = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button,[role=button],a')]
      .filter((e) => (e.innerText || '').trim().replace(/\s+/g, ' ') === 'Stay in demo')
      .map((e) => e.getBoundingClientRect()).find((r) => r.width > 0);
    return b ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
  }).catch(() => null);
  if (!btn) return false;
  await page.mouse.click(btn.x, btn.y);
  return true;
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
const cap = openCapture(path.join(OUT, 'captures', `cap-${stamp}.jsonl.gz`), {
  v: 1, harness: 'live-demo', botVersion: BOT_VERSION, startedAt: Date.now(), durationMs: DURATION_MS,
});

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'en-US',
    ...(VIDEO_DIR ? { recordVideo: { dir: VIDEO_DIR, size: { width: 1600, height: 900 }, fps: VIDEO_FPS } } : {}) });
  await ctx.addInitScript({ content: INIT });
  const page = await ctx.newPage();
  const videoT0 = Date.now(); // recording starts with the page
  page.on('websocket', (ws) => {
    if (runOver || !/tunlgrid|01tech-game/.test(ws.url())) return;
    conn++;
    const myConn = conn;
    events.push({ t: Date.now(), ev: 'WS_OPEN', conn: myConn });
    cap.event(Date.now(), 'WS_OPEN', { c: myConn, socket: socketLabel(ws.url()) });
    ws.on('framesent', (f) => { if (runOver) return; cap.frame(Date.now(), myConn, 's', f.payload); if (myConn === conn) onSent(f.payload); });
    ws.on('framereceived', (f) => { if (runOver) return; cap.frame(Date.now(), myConn, 'r', f.payload); if (myConn === conn) onRecv(f.payload); });
    ws.on('close', () => {
      if (runOver) return;
      events.push({ t: Date.now(), ev: 'WS_CLOSE', conn: myConn });
      cap.event(Date.now(), 'WS_CLOSE', { c: myConn });
    });
  });

  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.getByText(/You can play in demo mode|Game balance currency/i).first().waitFor({ state: 'visible', timeout: 60000 });
  await page.waitForTimeout(1500);
  const btn = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button,[role=button],a')]
      .filter((e) => (e.innerText || '').trim().replace(/\s+/g, ' ') === 'Demo mode')
      .map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0).sort((a, b) => b.y - a.y)[0];
    return b ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
  });
  if (!btn) throw new Error('demo button not found');
  await page.mouse.click(btn.x, btn.y);

  let vr = null;
  for (let i = 0; i < 90 && !vr; i++) {
    await page.waitForTimeout(1000);
    for (const f of page.frames()) {
      if (isVr(f.url()) && await f.evaluate(INSTRUMENT).catch(() => false)) { vr = f; break; }
    }
  }
  if (!vr) throw new Error('game frame with bot never appeared');

  const t0 = Date.now();
  const samples = [];
  const pageRows = [];
  const promptsDismissedS = [];
  let shotN = 0;
  while (Date.now() - t0 < DURATION_MS) {
    await page.waitForTimeout(1000);
    if (VIDEO_DIR && await dismissDemoPrompt(page)) promptsDismissedS.push(+((Date.now() - t0) / 1000).toFixed(1));
    if (vr.isDetached()) vr = page.frames().find((f) => isVr(f.url())) || vr;
    await vr.evaluate(INSTRUMENT).catch(() => {});
    const snap = await vr.evaluate(() => {
      const s = window.__vrBot.status();
      const rows = window.__vrLT ? window.__vrLT.rows.splice(0) : [];
      const m = window.wsManager;
      const txt = document.body.innerText || '';
      return {
        s: { mode: s.mode, inputMode: s.inputMode, localId: s.localId, myFood: s.myFood, myPos: s.myPos,
          edgeDist: s.edgeDist, edgeGap: s.edgeGap, arenaHalf: s.arenaHalf, worldHalf: s.worldHalf, border: s.border,
          snakes: s.snakes, gameSnakes: s.gameSnakes, foods: s.foods, foodRank: s.foodRank, lobbySize: s.lobbySize,
          lbRank: s.lbRank, isLeader: s.isLeader, kills: s.kills, boost: s.boost, goal: s.goal && s.goal.kind,
          safeT: s.safeT, risk: s.risk, planMs: s.planMs, rttMs: s.rttMs, gate: s.gate, staleSec: s.staleSec,
          heldFrames: s.heldFrames, passedFrames: s.passedFrames,
          enabled: s.enabled, hooksAlive: !!(m && m.onFoodsAdd && m.onFoodsAdd.__vrChain && m.onUpdate && m.onUpdate.__vrChain),
          dead: /YOU DIED/i.test(txt), deaths: window.__vrBot.deathSummary().total },
        rows,
      };
    }).catch((e) => ({ err: e.message }));
    if (snap.rows) pageRows.push(...snap.rows);
    samples.push({ t: Date.now(), ...(snap.s || {}), err: snap.err });
    if (snap.s) {
      const s = snap.s;
      cap.event(Date.now(), 'BOT', { c: conn, localId: s.localId, mode: s.mode, goal: s.goal, rttMs: s.rttMs, food: s.myFood, lbRank: s.lbRank, safeT: s.safeT, gate: s.gate, held: s.heldFrames, passed: s.passedFrames });
    }
    cap.flush();
    if (Date.now() - t0 > shotN * 60000) { await page.screenshot({ path: path.join(OUT, `live-${shotN}.png`) }).catch(() => {}); shotN++; }
  }
  runOver = true;
  const final = await vr.evaluate(() => ({
    deathSummary: window.__vrBot.deathSummary(), sessionStats: window.__vrBot.sessionStats(),
    deaths: window.__vrBot.deaths().slice(-40), alive: window.__vrBot.status(),
    lifeStartAt: window.__vrBot.state.lifeStartAt, peakFood: window.__vrBot.state.peakFood,
    traces: window.__vrBot.deathTraces ? window.__vrBot.deathTraces() : [],
  })).catch((e) => ({ err: e.message }));
  const tFinal = Date.now();
  fs.writeFileSync(path.join(OUT, 'death-traces.json'), JSON.stringify(final.traces || [], null, 1));
  await page.screenshot({ path: path.join(OUT, 'live-final.png') }).catch(() => {});
  const recording = page.video();
  let videoFile = null, videoCloseS = null;
  if (recording) {
    const tClose = Date.now();
    // Closing waits for the encoder's queue before the page goes, so end the game
    // first. Removing its frame needs no navigation, so no leave-page prompt.
    await page.evaluate(() => { for (const f of document.querySelectorAll('iframe')) f.remove(); }).catch(() => {});
    await ctx.close(); // the video is complete only once its context closes
    videoFile = path.join(VIDEO_DIR, `run-${stamp}.webm`);
    await recording.saveAs(videoFile);
    await recording.delete();
    videoCloseS = +((Date.now() - tClose) / 1000).toFixed(1);
  }
  await browser.close();
  await cap.close({ endedAt: Date.now(), connections: conn + 1 });

  // ---------------- analysis ----------------
  const bySeq = new Map(); for (const r of pageRows) bySeq.set(r.seq, r); // latest wins within run
  const conns = [...new Set(wireIn.map((w) => w.conn))];
  const seqByConn = conns.map((c) => {
    const ws = wireIn.filter((w) => w.conn === c);
    let nonInc = 0, dup = 0; const seen = new Set();
    for (let i = 0; i < ws.length; i++) { if (seen.has(ws[i].seq)) dup++; seen.add(ws[i].seq); if (i && ws[i].seq <= ws[i - 1].seq) nonInc++; }
    return { conn: c, frames: ws.length, firstSeq: ws[0] && ws[0].seq, lastSeq: ws.length ? ws[ws.length - 1].seq : null, duplicates: dup, nonIncreasing: nonInc };
  });
  let joined = 0, eqDesired = 0, diffPre = 0, injected = 0;
  for (const w of wireIn) {
    const p = bySeq.get(w.seq); if (!p || p.desired === null) continue;
    joined++; if (p.injected) injected++;
    if (Math.abs(norm(w.dir - p.desired)) < 0.01) eqDesired++;
    if (p.preMag >= 0.05 && Math.abs(norm(w.dir - p.pre)) > 0.1) diffPre++;
  }
  const inputAt = (c, t) => { let best = null; for (const w of wireIn) { if (w.conn !== c) continue; if (w.t <= t) best = w; else break; } return best; };
  const lagTable = [];
  for (let Lg = 0; Lg <= 1500; Lg += 100) {
    let n = 0, e = 0, nP = 0, eP = 0;
    for (const s of server) {
      const w = inputAt(s.conn, s.t - Lg); if (!w || s.t - w.t > Lg + 1000) continue;
      e += Math.abs(norm(s.angle - w.dir)); n++;
      const p = bySeq.get(w.seq); if (p && p.preMag >= 0.05) { eP += Math.abs(norm(s.angle - p.pre)); nP++; }
    }
    lagTable.push({ lagMs: Lg, n, errBotDeg: n ? +(e / n * 180 / Math.PI).toFixed(1) : null, nPre: nP, errClientDeg: nP ? +(eP / nP * 180 / Math.PI).toFixed(1) : null });
  }
  const best = lagTable.filter((r) => r.n > 50).sort((a, b) => a.errBotDeg - b.errBotDeg)[0] || null;
  const Lbest = best ? best.lagMs : 400;
  let aN = 0, aY = 0, pN = 0, pY = 0;
  for (let i = 1; i < server.length; i++) {
    const a = server[i - 1], b = server[i];
    if (a.conn !== b.conn || b.t - a.t > 500) continue;
    const om = norm(b.angle - a.angle); if (Math.abs(om) < 1e-3) continue;
    const w = inputAt(a.conn, a.t - Lbest); if (!w) continue;
    const want = norm(w.dir - a.angle);
    if (Math.abs(want) > 0.3) { aN++; if (Math.sign(want) === Math.sign(om)) aY++; }
    const p = bySeq.get(w.seq);
    if (p && p.preMag >= 0.05) { const wp = norm(p.pre - a.angle); if (Math.abs(wp) > 0.3) { pN++; if (Math.sign(wp) === Math.sign(om)) pY++; } }
  }
  const alive = samples.filter((s) => s.localId && !s.dead);
  const deadTransitions = samples.filter((s, i) => i && s.dead && !samples[i - 1].dead).length;
  const requeueGaps = [];
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].dead && !samples[i - 1].dead) {
      const tDead = samples[i].t;
      const nextLife = lives.find((l) => l.t > tDead);
      requeueGaps.push(nextLife ? +((nextLife.t - tDead) / 1000).toFixed(1) : null);
    }
  }
  const modeCounts = {}; const inputModeCounts = {};
  for (const s of alive) { modeCounts[s.mode] = (modeCounts[s.mode] || 0) + 1; inputModeCounts[s.inputMode] = (inputModeCounts[s.inputMode] || 0) + 1; }

  // ---- play outcome (fresh browser profile: every logged death is from this run)
  const myIds = new Set(lives.map((l) => l.localId));
  const ourKills = kills.filter((k) => myIds.has(k.killer) && k.victim !== k.killer);
  const ourDeathsWire = kills.filter((k) => myIds.has(k.victim));
  const runDeaths = (final.deaths || []);
  const lbRanks = alive.map((s) => s.lbRank).filter((v) => Number.isFinite(v));
  const lbHist = {}; for (const r of lbRanks) lbHist[r] = (lbHist[r] || 0) + 1;
  const planMs = alive.map((s) => s.planMs).filter((v) => Number.isFinite(v));
  const rtts = alive.map((s) => s.rttMs).filter((v) => Number.isFinite(v));
  const cur = final.alive && final.alive.localId
    ? { food: final.alive.myFood, peakFood: final.peakFood, lifeSec: +((tFinal - final.lifeStartAt) / 1000).toFixed(1), lbRank: final.alive.lbRank, kills: final.alive.kills }
    : null;
  const play = {
    finishedLives: runDeaths.map((d) => ({ lifeSec: d.lifeSec, peakFood: d.peakFood, kills: d.kills, lbRankAtDeath: d.lbRank, reason: d.reason, mode: d.mode, goal: d.goal, safeT: d.safeT, edgeGap: d.edgeGap })),
    currentLife: cur,
    maxFoodSeen: alive.length ? Math.max(...alive.map((s) => s.myFood || 0)) : 0,
    bestLbRank: lbRanks.length ? Math.min(...lbRanks) : null,
    lbRankSamples: lbHist,
    pctAliveSamplesAtRank1: alive.length ? +(100 * alive.filter((s) => s.lbRank === 1).length / alive.length).toFixed(1) : null,
    killsOnWire: ourKills.map((k) => ({ victim: k.victimName, at: [k.x, k.y], tS: +((k.t - t0) / 1000).toFixed(1) })),
    killsCountedByBot: runDeaths.reduce((a, d) => a + (d.kills || 0), 0) + (cur ? cur.kills || 0 : 0),
    ourDeathsOnWire: ourDeathsWire.map((k) => ({ killer: k.killerName, tS: +((k.t - t0) / 1000).toFixed(1) })),
    lobbyKillsOnWire: kills.length,
    boostFrameFrac: wireIn.length ? +(wireIn.filter((w) => w.boost).length / wireIn.length).toFixed(3) : null,
    goalCounts: alive.reduce((m, s) => { m[s.goal] = (m[s.goal] || 0) + 1; return m; }, {}),
    planMsAvgMax: planMs.length ? [+(planMs.reduce((a, b) => a + b, 0) / planMs.length).toFixed(2), Math.max(...planMs)] : null,
    rttMsAvg: rtts.length ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : null,
    gatePausedSamples: samples.filter((s) => s.gate).length,
    spawnHeldFrames: final.alive ? final.alive.heldFrames : null,
    clientPassedFrames: final.alive ? final.alive.passedFrames : null,
    stalls: {
      recv: gaps.recv.map((g) => ({ tS: +((g.t - t0) / 1000).toFixed(1), conn: g.conn, gapMs: g.gapMs })),
      sent: gaps.sent.map((g) => ({ tS: +((g.t - t0) / 1000).toFixed(1), conn: g.conn, gapMs: g.gapMs })),
      maxStaleSecAlive: alive.length ? Math.max(...alive.map((s) => s.staleSec || 0)) : null,
    },
  };
  const report = {
    durationS: DURATION_MS / 1000,
    connections: conn + 1, lives: lives.length,
    capture: { file: path.relative(path.join(__dirname, '..'), cap.file), records: cap.records,
      bytes: fs.statSync(cap.file).size, inexactFrames: decodeErrors },
    video: videoFile ? { file: path.relative(path.join(__dirname, '..'), videoFile), fps: VIDEO_FPS,
      bytes: fs.statSync(videoFile).size, offsetS: +((t0 - videoT0) / 1000).toFixed(1),
      closeWaitS: videoCloseS, demoPromptsDismissedS: promptsDismissedS } : null,
    deaths: { observedTransitions: deadTransitions, logged: final.deathSummary && final.deathSummary.total, requeueGapsS: requeueGaps },
    wire: { inputFrames: wireIn.length, perConnection: seqByConn, boostFrames: wireIn.filter((w) => w.boost).length },
    rewrite: { joinedFrames: joined, wireEqualsBotDesired: eqDesired, wireDiffersFromClientPre: diffPre, botInjectedFrames: injected },
    serverTracking: { serverSamples: server.length, best,
      lagTable: lagTable.filter((r) => r.lagMs % 300 === 0 || (best && r.lagMs === best.lagMs)),
      turnTowardBotInputPct: aN ? +(100 * aY / aN).toFixed(1) : null, turnSamples: aN,
      turnTowardClientInputPct: pN ? +(100 * pY / pN).toFixed(1) : null, turnSamplesClient: pN },
    world: {
      mapHalfFromWelcome: (events.find((e) => e.ev === 'WELCOME') || {}).mapHalf,
      botWorldHalf: [...new Set(alive.map((s) => s.worldHalf))],
      arenaHalfRange: alive.length ? [Math.min(...alive.map((s) => s.arenaHalf)), Math.max(...alive.map((s) => s.arenaHalf))] : null,
      borderSeenAlive: alive.filter((s) => s.border).length + '/' + alive.length,
      borderSample: (events.find((e) => e.ev === 'BORDER_SAMPLE') || {}).msg,
      maxEdgeDist: alive.length ? Math.max(...alive.map((s) => +s.edgeDist || 0)) : null,
    },
    entities: {
      samplesWithGhosts: alive.filter((s) => s.gameSnakes != null && s.snakes > s.gameSnakes).length + '/' + alive.length,
      hooksAliveSamples: alive.filter((s) => s.hooksAlive).length + '/' + alive.length,
      foodsRange: alive.length ? [Math.min(...alive.map((s) => s.foods)), Math.max(...alive.map((s) => s.foods))] : null,
    },
    botStatus: { modeCounts, inputModeCounts },
    play,
    final: { deathSummary: final.deathSummary, sessionStats: final.sessionStats, err: final.err },
    events: events.map((e) => ({ ...e, t: e.t - t0 })).filter((e) => e.ev !== 'BORDER_SAMPLE'),
  };
  fs.writeFileSync(path.join(OUT, 'live-report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(OUT, 'live-samples.json'), JSON.stringify(samples, null, 2));
  const { events: ev, ...summary } = report;
  console.log(JSON.stringify(summary, null, 2));
  console.log('events:', ev.map((e) => `${(e.t / 1000).toFixed(1)}s ${e.ev}${e.conn != null ? '#' + e.conn : ''}`).join(' | '));
})().catch(async (e) => {
  console.error('LIVE TEST FAILED:', e.stack || e.message);
  await cap.close({ endedAt: Date.now(), error: String(e.message || e) });
  process.exit(1);
});
