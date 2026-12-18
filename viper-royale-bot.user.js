// ==UserScript==
// @name         Viper Royale Auto-Player (demo arenas)
// @namespace    vxzqr/viper-royale
// @version      4.2.2
// @description  Auto-player for Viper Royale zero-stake demo arenas. Latency-aware trajectory planner: avoids bodies, heads and the shrinking border; collects remains; takes cut-off kills; boosts to win races. Paused outside demo sessions.
// @match        https://play.01tech.viperroyale.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // ===================== Early WebSocket hook (must run before game JS) ===
  (function earlyWsHook() {
    if (window.__vrWsHooked) return;
    window.__vrWsHooked = true;
    window.__vrPendingFrames = [];
    window.__vrBotReady = false;
    window.__vrDrainFrames = function () {
      if (!window.__vrOnWsMessage) return;
      const q = window.__vrPendingFrames;
      window.__vrPendingFrames = [];
      for (const d of q) {
        try { window.__vrOnWsMessage(d); } catch (_) {}
      }
    };
    const Orig = window.WebSocket;
    function Hooked(url, protocols) {
      const ws = protocols !== undefined ? new Orig(url, protocols) : new Orig(url);
      try { ws.binaryType = 'arraybuffer'; } catch (_) {}
      try {
        if (typeof url === 'string' && /token=|viper|game|01tech/i.test(url)) {
          window.__vrGameWs = ws;
        } else if (!window.__vrGameWs) {
          window.__vrGameWs = ws;
        }
      } catch (_) { window.__vrGameWs = ws; }
      // Ride the client's own per-frame input loop instead of racing it.
      // The client sends a 0x49 input frame every render tick from getInput()
      // (pointer/arrow/joystick). Two input streams on one socket collide by
      // sequence number and the client's (centered-pointer) frame wins, so a
      // bot that sends its own frames appears to do nothing. We rewrite the
      // dx/dy/boost payload of each outgoing input frame with the bot's desired
      // direction, keeping the client's sequence number, so exactly one
      // coherent stream reaches the server. __vrRawSend bypasses this hook for
      // the bot's own fallback frames (used only when the client emits none).
      try {
        const rawSend = ws.send.bind(ws);
        ws.__vrRawSend = rawSend;
        ws.send = function (data) {
          try {
            return rawSend(window.__vrPatchOutgoing ? window.__vrPatchOutgoing(data) : data);
          } catch (_) {
            return rawSend(data);
          }
        };
      } catch (_) {}
      ws.addEventListener('open', () => {
        if (window.__vrOnWsOpen) window.__vrOnWsOpen(ws);
      });
      ws.addEventListener('close', () => {
        if (window.__vrOnWsClose) window.__vrOnWsClose(ws);
      });
      ws.addEventListener('message', (ev) => {
        if (window.__vrOnWsMessage && window.__vrBotReady) {
          try { window.__vrOnWsMessage(ev.data); } catch (_) {}
        } else {
          window.__vrPendingFrames.push(ev.data);
          if (window.__vrPendingFrames.length > 12000) window.__vrPendingFrames.shift();
        }
      });
      return ws;
    }
    Hooked.prototype = Orig.prototype;
    Hooked.CONNECTING = Orig.CONNECTING;
    Hooked.OPEN = Orig.OPEN;
    Hooked.CLOSING = Orig.CLOSING;
    Hooked.CLOSED = Orig.CLOSED;
    window.WebSocket = Hooked;
  })();

  // ===================== Config ===========================================
  // Distances in world units, times in seconds. Safety is a hard constraint in
  // the planner; food, remains and cut-offs compete only among safe moves.
  const CFG = {
    enabled: true,
    // Safety
    safetyPad: 8,               // clearance beyond head+body radii that counts as contact
    bodySoft: 45,               // band beyond contact where body proximity costs risk
    interceptW: 2.5,            // risk weight: an enemy head can reach a point of our path first
    interceptSec: 0.4,          // its lead (s) at which that risk is full
    switchMargin: 0.2,          // score a new heading must gain over the current command
    borderSoft: 220,            // distance from the (projected) border where risk starts
    borderHard: 40,             // distance from the border that counts as a collision
    borderLookaheadSec: 2.0,    // status/goal filter: border as it will be this far ahead
    horizonSec: 1.3,            // planning horizon after our input takes effect
    stepSec: 0.06,
    headings: 32,
    // Goals
    foodRange: 900,
    aggression: 1.0,            // weight on cut-off kills
    cutSafetySec: 0.2,          // extra lead over an enemy head when crossing its path
    leaderAggressionMul: 0.3,   // while #1 on the leaderboard
    leaderPadExtra: 4,
    // Spawn escape. Live (47 lives, 2026-12-18): 27 spawned 180–232 u inside the
    // border, facing the centre among other fresh snakes; from there v4.0/v4.1
    // turned back to wall-side food and away from neighbours, and often took
    // 30 s to 2+ min to gain their first 9 food. Snakes under 40 food spent 60%
    // of their time within 350 u of the border gaining ~25 food/min, ~78 further in.
    // Off (0) since the live A/B (2026-12-18, 6+6 demo runs, ABBA, v4.2.0/4.2.1
    // with escapeStartGap 300 vs 0): ring lives were a median 522 u inside at
    // 10 s vs 204 u, but spent as much of their first minute within 350 u of the
    // border (54% vs 57%), died within 20 s in 7 of 21 vs 2 of 13, and gained a
    // median 54 vs 297 food by 60 s. Per run, after RTT: deaths/min +0.13 ± 0.21,
    // kills/min −0.52 ± 0.34, food gained/min −31 ± 41. Enable with 300.
    escapeStartGap: 0,          // a life spawning closer than this to the border heads for the centre
    escapeDoneGap: 550,         // until it is this far inside (450–600 u: fewest deaths, 0.14/min)
    escapeMaxSec: 15,           // or this long after spawn, whichever comes first
    // Weight on progress toward the centre meanwhile (otherwise progressW 1). Sim,
    // ring spawns (SPAWN=ring ATTACK=0.002, 96 seeds): 450 u in within 15 s in 77%
    // of lives at 2, 71% at 1, 52% with no escape; deaths/min 0.82 / 0.76 / 0.67
    // (±~0.1). At 32 seeds 4 and 8 died 30% / 58% more than no escape.
    escapeProgressW: 2,
    // Spawn hold. Until the bot's first command of a life, client input frames
    // went out unmodified, and the client aims at its pointer (getInput:
    // screenToWorld(pointer) − head), not along a snake that has just spawned.
    // Live 2026-12-18 (cap-20261218-034032 c0): the first frame left 0.26 s after
    // WELCOME at 219° while the snake faced 33°; nothing went in or out for 3.5 s
    // and the server ran the snake 192 u into the border. Fresh spawns face the
    // centre: initial_state angle = welcome→centre within 0.1° in all 61
    // non-resumed lives of 64 (3 resumed reconnects kept their old heading), and
    // initial_state preceded the client's first frame in only 17 of 64.
    spawnHold: true,
    // Boost (server: BOOST_DENIED low_food below some food level)
    boostEnabled: true,
    boostMinFood: 12,
    boostMinValue: 9,           // race for a cluster only if it is worth at least this
    boostDuty: 0.45,            // max boosting fraction (EMA over ~5 s), escapes exempt
    goldenBallValue: 40,        // unknown: food-equivalent value of the golden ball
    // Vision fallback (pointer wander before the local snake is known)
    useVisionFallback: true,
    // Loop
    tickHz: 20,
    hudEnabled: true,
    deathLogMax: 80,
    autoTuneEnabled: true,
  };

  const DEATH_LOG_KEY = '__vrBotDeathLog';
  const CFG_SNAPSHOT_KEY = '__vrBotCfgSnapshot';
  const SESSION_KEY = '__vrBotSession';
  const TUNE_KEYS = ['safetyPad', 'borderSoft', 'aggression', 'interceptW'];
  const CFG_BOUNDS = {
    safetyPad: [4, 24],
    borderSoft: [120, 420],
    aggression: [0.3, 1.6],
    interceptW: [1, 4],
  };
  const CFG_DEFAULTS = Object.fromEntries(TUNE_KEYS.map((k) => [k, CFG[k]]));
  const BOT_VERSION = '4.2.2';

  function loadPersistedCfg() {
    if (!CFG.autoTuneEnabled) return;
    try {
      const snap = JSON.parse(localStorage.getItem(CFG_SNAPSHOT_KEY) || 'null');
      if (!snap || !snap.cfg) return;
      for (const k of TUNE_KEYS) {
        if (typeof snap.cfg[k] === 'number') CFG[k] = clampCfg(k, snap.cfg[k]);
      }
    } catch (_) {}
  }

  // ===================== Protocol constants (from main-yApYQoUP.js) ========
  const OP = {
    TAILS_DIFF: 1, FOODS_DIFF: 2, WELCOME: 16, PONG: 17,
    INITIAL_STATE: 18, KILL: 19, LEADERBOARD: 20,
  };
  const TAIL = { SPAWN: 1, UPDATE: 2, CLEAR: 3, SYNC: 4 };
  const POS_SCALE = 8;          // be(i) = i / 8
  const ANGLE_SCALE = 65536;    // vn(i) = i / 65536 * 2π
  const RAD_SCALE = 100;        // rt(i) = i / 100
  const FOOD_XY_SCALE = 10;     // foods in FOODS_DIFF use /10
  const TWO_PI = Math.PI * 2;
  const TD = new TextDecoder();

  // ===================== Binary reader ====================================
  class Bin {
    constructor(buf) {
      this.view = new DataView(buf);
      this.offset = 0;
    }
    get remaining() { return this.view.byteLength - this.offset; }
    u8() { return this.view.getUint8(this.offset++); }
    i16() { const v = this.view.getInt16(this.offset, true); this.offset += 2; return v; }
    u16() { const v = this.view.getUint16(this.offset, true); this.offset += 2; return v; }
    u32() { const v = this.view.getUint32(this.offset, true); this.offset += 4; return v; }
    i64() { const v = this.view.getBigInt64(this.offset, true); this.offset += 8; return v; }
    varint() {
      let r = 0, s = 0;
      for (;;) {
        const b = this.u8();
        r += (b & 127) * Math.pow(2, s);
        if (!(b & 128)) break;
        s += 7;
      }
      return r;
    }
    fixedString(n) {
      const u = new Uint8Array(this.view.buffer, this.view.byteOffset + this.offset, n);
      this.offset += n;
      let z = u.indexOf(0); if (z === -1) z = n;
      return TD.decode(u.subarray(0, z));
    }
    prefixedString() {
      const n = this.u8();
      if (!n) return '';
      const u = new Uint8Array(this.view.buffer, this.view.byteOffset + this.offset, n);
      this.offset += n;
      return TD.decode(u);
    }
  }
  const be = i => i / POS_SCALE;
  const vn = i => (i / ANGLE_SCALE) * TWO_PI;
  const rt = i => i / RAD_SCALE;

  // ===================== EntityList =======================================
  /** @type {Map<string, Snake>} */
  const EntityList = new Map();
  /** @type {Map<number, {id:number,x:number,y:number,value:number}>} */
  const FoodList = new Map();

  /**
   * @typedef {object} Snake
   * @property {string} id
   * @property {string} name
   * @property {number} x
   * @property {number} y
   * @property {number} angle
   * @property {number} foodHeld
   * @property {number} baseRadius
   * @property {number} headRadius
   * @property {boolean} isBoosting
   * @property {{x:number,y:number}[]} path
   * @property {number} updatedAt
   */

  const World = {
    halfSize: 5000,
    wrap: false,
    tickRate: 20,
    // Live welcome cfg (legacy v1) overrides these; units are u/s and rad/s.
    baseSpeed: 138.516,
    boostSpeed: 271.796,
    turnRate: 6.09,
    headRadiusBase: 8,
    localId: null,
    ws: null,
    inputSeq: 0,
    connected: false,
    lastMsgAt: 0,
    // Steering target consumed by the outgoing-input hijack (__vrPatchOutgoing).
    desiredDx: 0,
    desiredDy: 0,
    desiredBoost: false,
    desiredValid: false,
    spawnHeading: null,    // radians held on client frames from WELCOME until the bot's first command of the life
    heldFrames: 0,         // client input frames rewritten to spawnHeading
    passedFrames: 0,       // client input frames that reached a live local snake unmodified
    sawGameInput: false,
    lastGameInputAt: 0,
    lastWireSeq: -1,       // highest input sequence the client has put on the wire
    botInjecting: false,   // true while the bot sends through wsManager.sendBinaryInput
    rawWelcomeAt: 0,       // last welcome parsed from raw frames (authoritative cfg)
    deathLatched: false,   // one death-log entry per death screen
    // Arena border: square, ±half on both axes (client bounds()). Fed by JSON
    // border_state; `half` moves toward `target` at `speed` u/s once no shrink
    // or grow is pending (client tick()).
    border: {
      active: false, half: 0, target: 0, speed: 0, shrinkSpeed: 15,
      pending: '', pendingTarget: 0, startsIn: 0, at: 0,
    },
    effectiveHalf: 5000,   // border half used for this tick's decisions
    entryFee: null,        // economics_info.entry_fee (0 in the demo arena)
    leaderboard: { top: [], at: 0 }, // lobby-wide top 10 by food_held
    golden: { phase: '', x: 0, y: 0, value: 0, at: 0 },
    boostDeniedAt: 0,
  };

  // Maximum turn rate (rad/s) vs a snake's baseRadius r (SPAWN/SYNC), fitted
  // from live demo captures (npm run tracks, 2026-12-18: 247 players, residual
  // ≤ 0.31%): cruising a + b·r, boosting × boostFactor. Measured over r 13.1–21.6
  // (food 10–776; above r 18.9 only our own snake, which follows the same line
  // within 0.5%; a refit on 741 players moved a and b by < 0.05%). The welcome
  // turn_rate (6.09 then) is ≈ the line at r = 10, below any live snake; the
  // law is assumed to scale with it. minRate only guards the extrapolation.
  const TURN_LAW = { a: 7.4661, b: -0.14146, boostFactor: 0.8502, fitTurnRate: 6.09, rMin: 13.1, rMax: 21.6, minRate: 1.5 };

  function ensureSnake(id) {
    let s = EntityList.get(id);
    if (!s) {
      s = {
        id, name: '', x: 0, y: 0, angle: 0, foodHeld: 0,
        baseRadius: World.headRadiusBase, headRadius: World.headRadiusBase * 1.04,
        isBoosting: false, path: [], updatedAt: 0,
      };
      EntityList.set(id, s);
    }
    return s;
  }

  function LocalPlayer() {
    return World.localId ? EntityList.get(World.localId) || null : null;
  }

  // ===================== Arena border (pure) ==============================
  function finiteOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function firstPositive(...vals) {
    for (const v of vals) {
      const n = finiteOrNull(v);
      if (n !== null && n > 0) return n;
    }
    return null;
  }

  // Welcome config: camelCase (client-normalized) or snake_case, nested under
  // cfg (live v1 JSON welcome) or at the message top level.
  function applyWelcomeCfg(cfg, top) {
    const c = cfg || {}, t = top || {};
    const half = firstPositive(c.worldHalfSize, c.world_half_size, t.worldHalfSize, t.world_half_size);
    if (half !== null) World.halfSize = half;
    const tick = firstPositive(c.tickRate, c.tick_rate, t.tickRate, t.tick_rate);
    if (tick !== null) World.tickRate = tick;
    const base = firstPositive(c.baseSpeed, c.base_speed, t.baseSpeed, t.base_speed);
    if (base !== null) World.baseSpeed = base;
    const boost = firstPositive(c.boostSpeed, c.boost_speed, t.boostSpeed, t.boost_speed);
    if (boost !== null) World.boostSpeed = boost;
    const turn = firstPositive(c.turnRate, c.turn_rate, t.turnRate, t.turn_rate);
    if (turn !== null) World.turnRate = turn;
    const head = firstPositive(c.headRadiusBase, c.head_radius_base, t.headRadiusBase, t.head_radius_base);
    if (head !== null) World.headRadiusBase = head;
  }

  // The client's _handleJson reads cfg fields from the welcome's top level and
  // substitutes these defaults when absent; live v1 nests them under cfg, so a
  // default-valued field is indistinguishable from a missing one.
  const CLIENT_CFG_DEFAULTS = {
    worldHalfSize: 5000, tickRate: 20, headRadiusBase: 8, baseSpeed: 3, boostSpeed: 6, turnRate: 3,
  };
  function informativeClientCfg(cfg) {
    const out = {};
    for (const [k, v] of Object.entries(cfg || {})) {
      if (CLIENT_CFG_DEFAULTS[k] !== v) out[k] = v;
    }
    return out;
  }

  // Client's default shrink speed (food-fx bundle: If=15), restored on reset().
  const BORDER_DEFAULT_SHRINK_SPEED = 15;
  function resetBorder(b) {
    Object.assign(b, {
      active: false, half: 0, target: 0, speed: 0, shrinkSpeed: BORDER_DEFAULT_SHRINK_SPEED,
      pending: '', pendingTarget: 0, startsIn: 0, at: 0,
    });
  }

  // border_state → border record; mirrors the client's border apply().
  function applyBorderState(b, msg, nowMs) {
    const half = finiteOrNull(msg.half_size), target = finiteOrNull(msg.target_half_size);
    if (!b.active && (half === null || target === null)) return false;
    if (half !== null) b.half = half;
    if (target !== null) b.target = target;
    const speed = finiteOrNull(msg.speed);
    if (speed !== null) b.speed = Math.max(0, speed);
    if (target !== null && half !== null && target < half && b.speed > 0) b.shrinkSpeed = b.speed;
    b.pending = msg.pending === 'grow' || msg.pending === 'shrink' ? msg.pending : '';
    const pt = finiteOrNull(msg.pending_target_half_size);
    b.pendingTarget = b.pending && pt !== null ? pt : 0;
    const si = finiteOrNull(msg.starts_in_sec);
    b.startsIn = b.pending && si !== null ? Math.max(0, si) : 0;
    b.active = true;
    b.at = nowMs;
    return true;
  }

  function moveToward(cur, target, maxStep) {
    if (!(maxStep > 0) || cur === target) return cur;
    return cur < target ? Math.min(target, cur + maxStep) : Math.max(target, cur - maxStep);
  }

  // Border half-size dtSec after the last border_state; mirrors the client's
  // tick(): no movement while a change is pending; a pending shrink becomes the
  // target when its countdown ends.
  function projectBorderHalf(b, dtSec) {
    if (!b.active) return null;
    let half = b.half, target = b.target, speed = b.speed, pending = b.pending, startsIn = b.startsIn;
    let t = Math.max(0, dtSec);
    if (pending) {
      const wait = Math.min(t, startsIn);
      startsIn -= wait;
      t -= wait;
      if (pending === 'shrink' && startsIn === 0 && b.pendingTarget > 0 && b.pendingTarget < half) {
        target = b.pendingTarget;
        speed = b.shrinkSpeed || speed;
        pending = '';
      }
    }
    if (!pending && half !== target && speed > 0) half = moveToward(half, target, speed * t);
    return half;
  }

  // Boundary used for avoidance: the tighter of the border now and after the
  // lookahead, so a closing border is respected before it arrives.
  function arenaHalf(nowMs) {
    const b = World.border;
    if (!b.active) return World.halfSize;
    const dt = (nowMs - b.at) / 1000;
    const now = projectBorderHalf(b, dt);
    const ahead = projectBorderHalf(b, dt + CFG.borderLookaheadSec);
    return Math.max(1, Math.min(now, ahead));
  }

  // Square arena: fraction of the border half along the nearer wall's axis.
  function edgeFraction(x, y, half) {
    return Math.max(Math.abs(x), Math.abs(y)) / half;
  }

  function onSpawnSession() {
    World.deathLatched = false;
    state.peakFood = 0;
    state.mode = 'idle';
    state.safeT = 0;
    state.wasLeaderThisRound = false;
    state.kills = 0;
    state.lifeStartAt = Date.now();
    state.spawnPos = null;
    state.spawnGap = null;
    state.escaping = false;
    state.lastAlive = null;
    state.cmdHeading = null;
    state.cmdBoost = false;
    state.cmdHistory.length = 0;
    state.boostDuty = 0;
    state.goal = null;
    World.golden.phase = '';
  }

  function getSession() {
    try {
      const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (s && typeof s.rounds === 'number') return s;
    } catch (_) {}
    return {
      startedAt: new Date().toISOString(),
      rounds: 0,
      bestPeak: 0,
      sumPeak: 0,
      peaks: [],
      byClass: { boundary: 0, player: 0, net: 0, other: 0 },
      leaderDeaths: 0,
      kills: 0,
      sumLifeSec: 0,
    };
  }

  function recordRoundEnd(entry) {
    const s = getSession();
    s.rounds += 1;
    const peak = entry.peakFood || 0;
    s.sumPeak += peak;
    s.peaks.push(peak);
    while (s.peaks.length > 100) {
      s.peaks.shift();
      s.sumPeak = s.peaks.reduce((a, b) => a + b, 0);
    }
    if (peak > s.bestPeak) s.bestPeak = peak;
    const cls = classifyDeath(entry.reason);
    s.byClass[cls] = (s.byClass[cls] || 0) + 1;
    if (entry.wasLeader) s.leaderDeaths = (s.leaderDeaths || 0) + 1;
    s.kills = (s.kills || 0) + (entry.kills || 0);
    s.sumLifeSec = (s.sumLifeSec || 0) + (entry.lifeSec || 0);
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch (_) {}
  }

  // ===================== WS parser registration ===========================
  function activeWs() {
    return World.ws || window.__vrGameWs || null;
  }
  function bindWs(ws) {
    if (!ws) return;
    World.ws = ws;
    World.connected = ws.readyState === 1;
  }

  function parseJson(str) {
    let e;
    try { e = JSON.parse(str); } catch { return; }
    if (e.type === 'client_message' && e.data) e = e.data;
    if (e.type === 'welcome') {
      World.localId = e.id;
      World.rawWelcomeAt = Date.now();
      resetBorder(World.border); // new connection: wait for its border_state
      onSpawnSession();
      applyWelcomeCfg(e.cfg, e);
      const me = ensureSnake(e.id);
      me.x = e.x; me.y = e.y; me.updatedAt = Date.now();
      // A new life: the previous life's command no longer applies. Hold the new
      // snake's heading until the bot's first command (patchOutgoingInput).
      World.desiredValid = false;
      World.spawnHeading = spawnHeadingOf(e.x, e.y, null);
    } else if (e.type === 'reconnect_info') {
      // A resumed snake keeps the heading it had; initial_state carries it.
      if (e.resumed) World.spawnHeading = null;
    } else if (e.type === 'initial_state') {
      EntityList.clear(); FoodList.clear();
      for (const r of (e.snakes || [])) {
        const s = ensureSnake(r.id);
        s.name = r.name || ''; s.x = r.x; s.y = r.y; s.angle = r.angle || 0;
        s.foodHeld = r.foodHeld || r.food_held || 0;
        s.isBoosting = !!(r.isBoosting || r.is_boosting);
        s.updatedAt = Date.now();
        if (r.id === World.localId && state.cmdHeading === null) World.spawnHeading = spawnHeadingOf(r.x, r.y, r.angle);
      }
      for (const f of (e.foods || [])) {
        FoodList.set(f.id, { id: f.id, x: f.x, y: f.y, value: f.value || f.v || 1 });
      }
    } else if (e.type === 'spawn') {
      const s = ensureSnake(e.id);
      Object.assign(s, {
        name: e.name || s.name, x: e.x, y: e.y, angle: e.angle || 0,
        foodHeld: e.foodHeld ?? e.food_held ?? s.foodHeld,
        baseRadius: e.baseRadius ?? e.base_radius ?? s.baseRadius,
        headRadius: e.headRadius ?? e.head_radius ?? s.headRadius,
        path: (e.path || []).map(p => ({ x: p.x, y: p.y })),
        updatedAt: Date.now(),
      });
    } else if (e.type === 'update') {
      if (!EntityList.has(e.id) && (e.x == null || e.y == null)) return;
      const s = ensureSnake(e.id);
      s.angle = e.angle || s.angle;
      if (e.x != null) s.x = e.x;
      if (e.y != null) s.y = e.y;
      s.isBoosting = !!(e.isBoosting ?? e.is_boosting);
      if (e.foodHeld != null || e.food_held != null) s.foodHeld = e.foodHeld ?? e.food_held;
      s.updatedAt = Date.now();
    } else if (e.type === 'sync') {
      const s = ensureSnake(e.id);
      s.angle = e.angle || s.angle; s.x = e.x; s.y = e.y;
      s.foodHeld = e.foodHeld ?? e.food_held ?? s.foodHeld;
      s.baseRadius = e.baseRadius ?? e.base_radius ?? s.baseRadius;
      s.headRadius = e.headRadius ?? e.head_radius ?? s.headRadius;
      if (e.path) s.path = e.path.map(p => ({ x: p.x, y: p.y }));
      s.updatedAt = Date.now();
    } else if (e.type === 'clear' || e.type === 'kill') {
      const id = e.id || e.victimId || e.victim_id;
      if (id) EntityList.delete(id);
    } else if (e.type === 'foods' || e.type === 'foods_diff') {
      for (const f of (e.added || e.foods || [])) FoodList.set(f.id, { id: f.id, x: f.x, y: f.y, value: f.value || f.v || 1 });
      for (const id of (e.removed || [])) FoodList.delete(id);
    } else if (e.type === 'foods_snapshot') {
      FoodList.clear();
      for (const f of (e.foods || [])) FoodList.set(f.id, { id: f.id, x: f.x, y: f.y, value: f.v ?? f.value ?? 1 });
    } else if (e.type === 'border_state') {
      applyBorderState(World.border, e, Date.now());
      const mapHalf = firstPositive(e.map_half_size, e.world_half_size);
      if (mapHalf !== null) World.halfSize = mapHalf;
    } else if (e.type === 'economics_info') {
      World.entryFee = finiteOrNull(e.entry_fee);
    } else if (e.type === 'leaderboard') {
      World.leaderboard = { top: parseLeaderboardTop(e.top), at: Date.now() };
    } else if (typeof e.type === 'string' && e.type.startsWith('golden_ball_')) {
      applyGoldenBall(World.golden, e, Date.now());
    }
  }

  function parseLeaderboardTop(top) {
    const out = [];
    for (const r of Array.isArray(top) ? top : []) {
      if (!r || !r.id) continue;
      out.push({ id: r.id, name: r.name || '', food: finiteOrNull(r.food_held ?? r.foodHeld) ?? 0 });
    }
    return out;
  }

  // Client handlers: announced/spawned/dropped carry x,y; picked_up names the
  // holder; cashed_out ends the ball.
  function applyGoldenBall(g, e, nowMs) {
    const phase = e.type.slice('golden_ball_'.length);
    if (phase === 'spawned' || phase === 'dropped' || phase === 'announced') {
      const x = finiteOrNull(e.x), y = finiteOrNull(e.y);
      if (x === null || y === null) return;
      g.phase = phase === 'announced' ? 'announced' : 'loose';
      g.x = x; g.y = y;
    } else if (phase === 'picked_up') {
      g.phase = 'held';
    } else if (phase === 'cashed_out') {
      g.phase = '';
    } else {
      return;
    }
    const v = finiteOrNull(e.value);
    if (v !== null) g.value = v;
    g.at = nowMs;
  }

  function parseBinary(buf) {
    if (buf.byteLength < 1) return;
    const r = new Bin(buf);
    const op = r.u8();
    switch (op) {
      case OP.WELCOME: {
        const id = r.fixedString(12);
        const x = be(r.i16()), y = be(r.i16());
        const ver = r.u8();
        World.halfSize = be(r.i16());
        World.wrap = r.u8() !== 0;
        World.tickRate = r.u8();
        r.u16(); // segmentSpacing
        r.u16(); // initialSegments
        World.headRadiusBase = rt(r.u16());
        r.u16(); // headRadiusMax
        r.u16(); // radiusGrowthExp
        World.baseSpeed = rt(r.u16());
        World.boostSpeed = rt(r.u16());
        World.turnRate = rt(r.u16());
        World.localId = id;
        World.rawWelcomeAt = Date.now();
        resetBorder(World.border);
        onSpawnSession();
        const me = ensureSnake(id);
        me.x = x; me.y = y; me.updatedAt = Date.now();
        void ver;
        break;
      }
      case OP.INITIAL_STATE: {
        const serverTime = r.varint(); const tick = r.varint();
        EntityList.clear();
        const nSnakes = r.u16();
        for (let i = 0; i < nSnakes; i++) {
          const id = r.fixedString(12);
          const s = ensureSnake(id);
          s.name = r.prefixedString();
          s.skinCode = r.u8();
          s.x = be(r.i16()); s.y = be(r.i16());
          s.angle = vn(r.u16());
          s.foodHeld = r.varint();
          s.isBoosting = r.u8() !== 0;
          s.cashoutFlags = r.u8();
          s.updatedAt = Date.now();
        }
        FoodList.clear();
        const nFood = r.varint();
        for (let i = 0; i < nFood; i++) {
          const id = r.varint();
          const x = be(r.i16()), y = be(r.i16()), value = r.u8();
          FoodList.set(id, { id, x, y, value });
        }
        void serverTime; void tick;
        break;
      }
      case OP.TAILS_DIFF: {
        r.varint(); // seq
        const serverTime = r.varint();
        const tick = r.varint();
        const count = r.u16();
        for (let i = 0; i < count; i++) {
          const id = r.fixedString(12);
          const kind = r.u8();
          if (kind === TAIL.SPAWN) parseSpawn(r, id, serverTime, tick);
          else if (kind === TAIL.UPDATE) parseUpdate(r, id);
          else if (kind === TAIL.CLEAR) EntityList.delete(id);
          else if (kind === TAIL.SYNC) parseSync(r, id);
          else break;
        }
        break;
      }
      case OP.FOODS_DIFF: {
        r.varint(); // seq
        r.varint(); // prevSeq
        r.varint(); // serverTime
        r.varint(); // tick
        r.varint(); // foodVersion
        const nAdd = r.varint();
        for (let i = 0; i < nAdd; i++) {
          const id = r.varint();
          const x = r.i16() / FOOD_XY_SCALE;
          const y = r.i16() / FOOD_XY_SCALE;
          const value = r.u8();
          FoodList.set(id, { id, x, y, value });
        }
        const nRem = r.varint();
        for (let i = 0; i < nRem; i++) FoodList.delete(r.varint());
        break;
      }
      case OP.KILL: {
        r.varint(); // seq
        const victimId = r.fixedString(12);
        r.prefixedString(); // victimName
        r.fixedString(12);  // killerId
        r.prefixedString(); // killerName
        r.i16(); r.i16();   // x,y
        r.varint();         // tick
        EntityList.delete(victimId);
        break;
      }
      default:
        break;
    }
  }

  function parseSpawn(r, id, serverTime, tick) {
    const angle = vn(r.u16());
    const x = be(r.i16()), y = be(r.i16());
    const foodHeld = r.varint();
    const skinCode = r.u8();
    const flags = r.u8();
    if (flags & 2) r.u8(); // countdown
    if (flags & 4) r.u8(); // cashoutWindow
    const baseRadius = rt(r.u16());
    const name = r.prefixedString();
    const nPath = r.u16();
    const path = [];
    let cx = 0, cy = 0;
    for (let i = 0; i < nPath; i++) {
      const dx = r.i16(), dy = r.i16();
      if (i === 0) { cx = dx; cy = dy; } else { cx += dx; cy += dy; }
      path.push({ x: be(cx), y: be(cy) });
    }
    const s = ensureSnake(id);
    Object.assign(s, {
      name, x, y, angle, foodHeld, skinCode, cashoutFlags: flags,
      baseRadius, headRadius: baseRadius * 1.04, path, updatedAt: Date.now(),
    });
    void serverTime; void tick;
  }

  function parseUpdate(r, id) {
    const angle = vn(r.u16());
    const flags = r.u8();
    const isBoosting = (flags & 1) !== 0;
    const hasPos = (flags & 2) !== 0;
    let x = 0, y = 0;
    if (hasPos) { x = be(r.i16()); y = be(r.i16()); }
    // Bytes consumed; like the client, ignore position-less updates for
    // snakes we have not seen spawn (would otherwise sit at 0,0).
    if (!hasPos && !EntityList.has(id)) return;
    const s = ensureSnake(id);
    s.angle = angle;
    s.isBoosting = isBoosting;
    if (hasPos) { s.x = x; s.y = y; }
    // Approximate path: push previous head, keep last ~40 points.
    if (hasPos) {
      s.path.push({ x: s.x, y: s.y });
      if (s.path.length > 48) s.path.splice(0, s.path.length - 48);
    }
    s.updatedAt = Date.now();
  }

  function parseSync(r, id) {
    const angle = vn(r.u16());
    const x = be(r.i16()), y = be(r.i16());
    const foodHeld = r.varint();
    const flags = r.u8();
    if (flags & 2) r.u8();
    if (flags & 4) r.u8();
    const baseRadius = rt(r.u16());
    const s = ensureSnake(id);
    Object.assign(s, {
      angle, x, y, foodHeld, cashoutFlags: flags,
      baseRadius, headRadius: baseRadius * 1.04, updatedAt: Date.now(),
    });
  }

  // Attach parser to the early WebSocket hook and replay queued frames.
  window.__vrOnWsOpen = (ws) => { bindWs(ws); };
  window.__vrOnWsClose = (ws) => {
    if (World.ws === ws) {
      World.connected = false;
      EntityList.clear();
      FoodList.clear();
    }
  };
  function ingestWsData(data) {
    World.lastMsgAt = Date.now();
    if (data instanceof ArrayBuffer) parseBinary(data);
    else if (data instanceof Blob) {
      data.arrayBuffer().then((ab) => parseBinary(ab)).catch(() => {});
    } else if (typeof data === 'string') parseJson(data);
  }
  window.__vrOnWsMessage = (data) => { ingestWsData(data); };
  // __vrBotReady + drain happen at the end of this script, after all state it
  // touches (state, CFG-derived values) is initialized.

  // Debug / late-load: game exposes window.wsManager with the live socket.
  function tapWs(ws) {
    if (!ws || ws.__vrTapBound) return;
    ws.__vrTapBound = true;
    try { ws.binaryType = 'arraybuffer'; } catch (_) {}
    window.__vrGameWs = ws;
    bindWs(ws);
    // Input only here; entity state comes from the early WS hook or wsManager callbacks.
  }
  // Creates an entity only from a payload that carries a position: the client
  // ignores angle-only updates for snakes it does not track, and creating one
  // here would leave a phantom at the (0,0) default.
  function syncSnakeObj(s) {
    if (!s || !s.id) return;
    if (!EntityList.has(s.id) && !(Number.isFinite(s.x) && Number.isFinite(s.y))) return;
    const ent = ensureSnake(s.id);
    if (s.name != null) ent.name = s.name;
    if (s.x != null) ent.x = s.x;
    if (s.y != null) ent.y = s.y;
    if (s.angle != null) ent.angle = s.angle;
    if (s.foodHeld != null) ent.foodHeld = s.foodHeld;
    if (s.food_held != null) ent.foodHeld = s.food_held;
    if (s.baseRadius != null) ent.baseRadius = s.baseRadius;
    if (s.headRadius != null) ent.headRadius = s.headRadius;
    if (s.isBoosting != null) ent.isBoosting = !!s.isBoosting;
    if (s.path) ent.path = s.path.map((p) => ({ x: p.x, y: p.y }));
    ent.updatedAt = Date.now();
    noteMotion(ent, ent.updatedAt);
  }

  // movedAt = when this snake's position last changed, from any writer.
  function noteMotion(s, nowMs) {
    if (s.x !== s.seenX || s.y !== s.seenY || !s.movedAt) {
      s.seenX = s.x; s.seenY = s.y; s.movedAt = nowMs;
    }
  }

  // The client assigns wsManager.onX handlers during game setup, which can
  // replace ours. Every attach pass re-wraps any handler that is not our wrapper.
  // The client's handler runs first and its exceptions propagate unchanged (the
  // client's parser relies on them to request a food resync).
  function hookWsManagerCallbacks(m) {
    const chain = (name, fn) => {
      const prev = m[name];
      if (typeof prev === 'function' && prev.__vrChain) return;
      const wrapper = function (...args) {
        try {
          return typeof prev === 'function' ? prev.apply(this, args) : undefined;
        } finally {
          try { fn(...args); } catch (_) {}
        }
      };
      wrapper.__vrChain = true;
      m[name] = wrapper;
    };
    chain('onWelcome', (w) => {
      if (!w || !w.id) return;
      const fromRaw = Date.now() - World.rawWelcomeAt < 3000;
      World.localId = w.id;
      if (!fromRaw) {
        // Late load: no raw welcome seen, so the client-normalized cfg is all
        // there is; its default-valued fields carry no information.
        resetBorder(World.border);
        onSpawnSession();
        applyWelcomeCfg(informativeClientCfg(w.cfg || w.config), {});
      }
      syncSnakeObj(w);
    });
    chain('onBorderState', (b) => {
      if (b) applyBorderState(World.border, b, Date.now());
    });
    chain('onInitialState', (st) => {
      if (!st) return;
      EntityList.clear();
      FoodList.clear();
      for (const s of (st.snakes || [])) syncSnakeObj(s);
      for (const f of (st.foods || [])) {
        FoodList.set(f.id, { id: f.id, x: f.x, y: f.y, value: f.value || f.v || 1 });
      }
    });
    chain('onSpawn', syncSnakeObj);
    chain('onUpdate', syncSnakeObj);
    chain('onSync', syncSnakeObj);
    chain('onClear', (arg) => {
      const id = typeof arg === 'string' ? arg : (arg && arg.id);
      if (id) EntityList.delete(id);
    });
    chain('onKill', (k) => {
      const id = k && (k.victimId || k.victim_id || k.id);
      const killer = k && (k.killerId || k.killer_id);
      if (killer && killer === World.localId && id !== World.localId) state.kills += 1;
      if (id) EntityList.delete(id);
    });
    chain('onBoostDenied', () => { World.boostDeniedAt = Date.now(); });
    chain('onFoodsSnapshot', (e) => {
      FoodList.clear();
      for (const f of (e && (e.foods || e)) || []) {
        FoodList.set(f.id, { id: f.id, x: f.x, y: f.y, value: f.v ?? f.value ?? 1 });
      }
    });
    chain('onFoodsAdd', (items) => {
      for (const f of items || []) {
        FoodList.set(f.id, { id: f.id, x: f.x, y: f.y, value: f.value || f.v || 1 });
      }
    });
    chain('onFoodsRemove', (ids) => {
      for (const id of ids || []) FoodList.delete(id);
    });
  }

  function resolveLocalIdFromDebug() {
    if (World.localId) return;
    const m = window.wsManager;
    if (!m) return;
    const candidates = [m.mySnakeId, m.localSnakeId, m.playerSnakeId, m.selfSnakeId];
    for (const id of candidates) {
      if (typeof id === 'string' && id) { World.localId = id; return; }
    }
    const gs = window.gameSnakes;
    if (gs && gs.size === 1) {
      World.localId = [...gs.keys()][0];
    }
  }

  function onDeathScreen() {
    const txt = (document.body && document.body.innerText || '').slice(0, 500);
    return /YOU DIED|CONNECTION LOST|demo session has ended|Game could not start/i.test(txt);
  }

  function syncFromGameSnakes() {
    if (onDeathScreen()) {
      EntityList.clear();
      FoodList.clear();
      return;
    }
    const gs = window.gameSnakes;
    if (!gs || typeof gs.forEach !== 'function' || gs.size === 0) return;
    gs.forEach((s, id) => syncSnakeObj(s.id ? s : { ...s, id }));
    // The client's snake map is authoritative for membership when exposed.
    if (typeof gs.has === 'function') {
      for (const id of EntityList.keys()) {
        if (id !== World.localId && !gs.has(id)) EntityList.delete(id);
      }
    }
    resolveLocalIdFromDebug();
  }

  function attachWsManagerBridge() {
    const m = window.wsManager;
    if (!m) return;
    hookWsManagerCallbacks(m);
    tapWs(m.ws);
    if (!m.__vrWsPoll) {
      m.__vrWsPoll = setInterval(() => tapWs(m.ws), 400);
    }
  }
  attachWsManagerBridge();
  setInterval(attachWsManagerBridge, 500);

  // ===================== Binary input =====================================
  function writeVarint(view, offset, n) {
    let v = n >>> 0;
    while (v >= 128) { view.setUint8(offset++, (v & 127) | 128); v >>>= 7; }
    view.setUint8(offset++, v & 127);
    return offset;
  }

  const clampUnit = v => Math.max(-1, Math.min(1, v));

  // Send that skips the input-hijack wrapper, so the bot's own fallback frames
  // are not mistaken for client input (which would suppress further fallbacks).
  function rawSocketSend(ws, payload) {
    const fn = ws.__vrRawSend || ws.send.bind(ws);
    return fn(payload);
  }

  // Rewrite the dx/dy/boost of the client's own outgoing 0x49 input frames with
  // the bot's desired direction, preserving the client's sequence number.
  // Frame layout: u8 opcode(73) | varint seq | i16 dx | i16 dy | u8 boost.
  // Returns `data` unchanged for anything that is not a steerable input frame.
  function patchOutgoingInput(data) {
    let u8;
    if (data instanceof ArrayBuffer) u8 = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else return data; // strings (hello/ping/etc.), Blobs — leave alone
    if (u8.length < 1 || u8[0] !== 73) return data; // not an input frame
    // Decode the LEB128 sequence to reach dx.
    let o = 1, seq = 0, shift = 0;
    for (;;) {
      if (o >= u8.length) return data; // truncated varint — leave untouched
      const b = u8[o++];
      seq += (b & 127) * Math.pow(2, shift);
      if (!(b & 128)) break;
      shift += 7;
    }
    if (seq > World.lastWireSeq) World.lastWireSeq = seq;
    if (!World.botInjecting) {
      World.sawGameInput = true;
      World.lastGameInputAt = Date.now();
    }
    if (!CFG.enabled) return data; // let the human drive
    if (o + 5 > u8.length) return data; // malformed — do not corrupt it
    let dx, dy, boost;
    if (World.desiredValid) {
      dx = World.desiredDx; dy = World.desiredDy; boost = World.desiredBoost;
    } else if (stakeGate(IS_DEMO_SESSION, World.entryFee, gameSocketUrl())) {
      return data; // paused arena: the client drives
    } else if (CFG.spawnHold && World.spawnHeading !== null) {
      // The client aims at its pointer, unrelated to a snake that has just
      // spawned, and its first frame often leaves before the bot's first tick.
      dx = Math.cos(World.spawnHeading); dy = Math.sin(World.spawnHeading); boost = false;
      World.heldFrames++;
    } else {
      if (World.localId && !World.deathLatched && !World.botInjecting) World.passedFrames++;
      return data; // no command and no new snake to hold: the client drives
    }
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    dv.setInt16(o, Math.round(clampUnit(dx) * 32767), true);
    dv.setInt16(o + 2, Math.round(clampUnit(dy) * 32767), true);
    dv.setUint8(o + 4, boost ? 1 : 0);
    return data;
  }
  window.__vrPatchOutgoing = patchOutgoingInput;

  // Heading of a snake that has just spawned: initial_state's angle when known,
  // else toward the arena centre, which every fresh spawn faces (CFG.spawnHold).
  function spawnHeadingOf(x, y, angle) {
    if (Number.isFinite(angle)) return angle;
    if (!Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y === 0)) return null;
    return Math.atan2(-y, -x);
  }

  // Fallback through the client's own sender, so the frame uses the client's
  // inputSeq counter and can never duplicate or reorder its sequence.
  function sendClientInput(dx, dy, boost) {
    const m = window.wsManager;
    if (!m || typeof m.sendBinaryInput !== 'function') return false;
    if (!m.ws || m.ws.readyState !== 1) return false;
    World.botInjecting = true;
    try { m.sendBinaryInput(dx, dy, boost); return true; } catch (_) { return false; } finally {
      World.botInjecting = false;
    }
  }

  // Last-resort sender with the bot's own counter (no wsManager exposed). Starts
  // after the highest sequence the client has used, so it does not go backwards.
  function sendBinaryInput(dx, dy, boost) {
    const ws = activeWs();
    if (!ws || ws.readyState !== 1) return false;
    const sx = Math.round(clampUnit(dx) * 32767);
    const sy = Math.round(clampUnit(dy) * 32767);
    const buf = new ArrayBuffer(11);
    const view = new DataView(buf);
    let o = 0;
    const seq = Math.max(World.inputSeq, World.lastWireSeq + 1);
    World.inputSeq = seq + 1;
    World.lastWireSeq = seq;
    view.setUint8(o++, 73); // 'I'
    o = writeVarint(view, o, seq);
    view.setInt16(o, sx, true); o += 2;
    view.setInt16(o, sy, true); o += 2;
    view.setUint8(o++, boost ? 1 : 0);
    try { rawSocketSend(ws, buf.slice(0, o)); return true; } catch { return false; }
  }

  function sendJsonInput(dx, dy, boost) {
    const ws = activeWs();
    if (!ws || ws.readyState !== 1) return false;
    try {
      rawSocketSend(ws, JSON.stringify({ type: 'input', dx, dy, boost: !!boost }));
      return true;
    } catch { return false; }
  }

  // ===================== Decision =========================================
  const state = {
    frame: 0,
    heading: 0,          // last commanded heading (rad)
    cmdHeading: null,    // heading on the wire; null until the first command this life
    cmdBoost: false,
    boostDuty: 0,        // EMA of boost on/off over ~5 s
    mode: 'idle',        // food | remains | cut | golden | roam | escape | evade | paused | idle
    goal: null,
    safeT: 0,            // collision-free seconds on the chosen move (capped at the horizon)
    risk: 0,
    planMs: 0,
    rttMs: null,
    staleSec: 0,         // age of our own position beyond one server tick
    cmdHistory: [],      // [{t, a, boost}] commands of the last 3 s, send order
    enemyCount: 0,
    foodCount: 0,
    myFood: 0,
    peakFood: 0,
    foodRank: 0,
    lobbySize: 0,
    lbRank: null,
    isLeader: false,
    wasLeaderThisRound: false,
    kills: 0,
    lifeStartAt: 0,
    spawnPos: null,      // first own position this life
    spawnGap: null,      // its distance inside the border, once the border is known
    escaping: false,     // spawn escape in progress (see CFG.escape*)
    lastAlive: null,
    gate: '',
  };

  function dist2(ax, ay, bx, by) {
    const dx = ax - bx, dy = ay - by;
    return dx * dx + dy * dy;
  }
  function hypot(dx, dy) { return Math.sqrt(dx * dx + dy * dy); }
  function normAngle(a) {
    a = (a + Math.PI) % TWO_PI;
    if (a < 0) a += TWO_PI;
    return a - Math.PI;
  }
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const perfNow = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

  function lobbyFoodRank(me) {
    let larger = 0, total = 0, lobbyMax = me.foodHeld;
    for (const [id, s] of EntityList) {
      if (id === me.id) continue;
      total += 1;
      if (s.foodHeld > me.foodHeld) larger += 1;
      if (s.foodHeld > lobbyMax) lobbyMax = s.foodHeld;
    }
    return {
      rank: total === 0 ? 1 : larger + 1,
      total: total + 1,
      larger,
      lobbyMax,
      isLeader: larger === 0 && total > 0,
    };
  }

  // Lobby-wide rank from the server's top-10 leaderboard; past the list it is
  // 1 + the number of listed snakes holding more food.
  function leaderboardRank(top, myId, myFood) {
    if (!top || top.length === 0) return null;
    for (let i = 0; i < top.length; i++) if (top[i].id === myId) return i + 1;
    let above = 0;
    for (const r of top) if (r.food > myFood) above += 1;
    return above + 1;
  }

  // Snakes that leave view are dropped from the client's map without a CLEAR we
  // can see; without pruning they linger as phantom obstacles and inflate rank.
  const STALE_ENTITY_MS = 3000;
  function pruneStaleEntities(nowMs) {
    for (const [id, s] of EntityList) {
      if (id !== World.localId && nowMs - s.updatedAt > STALE_ENTITY_MS) EntityList.delete(id);
    }
  }

  // ===================== Planner (pure) ===================================
  // Time t = 0 is now in our view. The local head is client-extrapolated to
  // about server-now, remote snakes are drawn ~viewLag behind it, and our input
  // reaches the server ~blind later (both from the measured RTT).

  function pointSegDist2(px, py, ax, ay, bx, by) {
    const abx = bx - ax, aby = by - ay;
    const len2 = abx * abx + aby * aby;
    let t = len2 > 0 ? ((px - ax) * abx + (py - ay) * aby) / len2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const dx = px - ax - abx * t, dy = py - ay - aby * t;
    return dx * dx + dy * dy;
  }

  // Flat [x0, y0, x1, y1, …] from tail to head. The client's path runs tail →
  // head with vertices only at bends, and its last vertex can trail the head.
  function bodyPolyline(s) {
    const pts = [];
    for (const p of s.path || []) {
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) pts.push(p.x, p.y);
    }
    const n = pts.length;
    if (n === 0 || Math.hypot(pts[n - 2] - s.x, pts[n - 1] - s.y) > 0.5) pts.push(s.x, s.y);
    return pts;
  }

  function polylineLength(pts) {
    let len = 0;
    for (let k = 0; k + 3 < pts.length; k += 2) len += Math.hypot(pts[k + 2] - pts[k], pts[k + 3] - pts[k + 1]);
    return len;
  }

  // Outside the measured sizes each side errs toward safety: our snake follows
  // the falling line (never assumed to turn faster than measured), enemies keep
  // the rate of the largest measured size (never assumed to turn slower).
  function maxTurnRate(r, boosting, own) {
    const L = TURN_LAW;
    const rr = !Number.isFinite(r) ? L.rMin : own ? Math.max(r, L.rMin) : clamp(r, L.rMin, L.rMax);
    const w = Math.max(L.minRate, (L.a + L.b * rr) * (World.turnRate / L.fitTurnRate));
    return boosting ? w * L.boostFactor : w;
  }

  // Head trajectory with a rate-limited turn: the command already on the wire
  // steers until P.blind, the candidate command after. Server order per tick:
  // turn (limit of that tick's boost state), then move along the new heading.
  // blindCmds (optional): per-step (heading, speed) pairs the server is still
  // executing during the blind window; without it prevCmd/prevSpeed hold.
  function simulateHead(x, y, a, prevCmd, prevSpeed, cmd, speed, P, out, blindCmds) {
    const turnCruise = P.turnCruise * P.dt, turnBoost = P.turnBoost * P.dt;
    const nHist = blindCmds ? blindCmds.length >> 1 : 0;
    for (let i = 0; i < P.steps; i++) {
      const early = i * P.dt < P.blind;
      const hist = early && i < nHist;
      const v = early ? (hist ? blindCmds[2 * i + 1] : prevSpeed) : speed;
      const maxTurn = v > P.baseSpeed ? turnBoost : turnCruise;
      const d = normAngle((early ? (hist ? blindCmds[2 * i] : prevCmd) : cmd) - a);
      a += d > maxTurn ? maxTurn : (d < -maxTurn ? -maxTurn : d);
      x += Math.cos(a) * v * P.dt;
      y += Math.sin(a) * v * P.dt;
      out[2 * i] = x;
      out[2 * i + 1] = y;
    }
    return out;
  }

  // The command sent at now − blind + τ is the one the server applies at τ, so
  // the blind window replays what was actually sent (live: replaying only the
  // latest command fed a tick-by-tick flip-flop under 600+ ms RTT).
  // history: [{t, a, boost}] in send order.
  function blindCommands(history, nowMs, P, fallbackA, fallbackBoost) {
    const n = Math.ceil(P.blind / P.dt - 1e-9);
    const out = new Float64Array(2 * n);
    let j = -1;
    for (let i = 0; i < n; i++) {
      const sendT = nowMs - (P.blind - i * P.dt) * 1000;
      while (j + 1 < history.length && history[j + 1].t <= sendT) j++;
      const a = j >= 0 ? history[j].a : fallbackA;
      const boost = j >= 0 ? history[j].boost : fallbackBoost;
      out[2 * i] = a;
      out[2 * i + 1] = boost ? P.boostSpeed : P.baseSpeed;
    }
    return out;
  }

  // An enemy over the planning window: body held where it is, head advancing
  // along its heading (laying new body behind it). Turns we cannot predict are
  // covered by the interception term in scoreTrajectory.
  function buildObstacle(e, myRadius, P) {
    const body = bodyPolyline(e);
    const v = e.isBoosting ? P.boostSpeed : P.baseSpeed;
    const vx = Math.cos(e.angle) * v, vy = Math.sin(e.angle) * v;
    const lag = P.viewLag + (e.staleSec || 0);
    const hx = e.x + vx * lag, hy = e.y + vy * lag;
    const rBody = (e.baseRadius || 10) + myRadius + P.pad;
    const rHead = (e.headRadius || 10) + myRadius + P.pad;
    const T = P.steps * P.dt;
    const ex = hx + vx * T, ey = hy + vy * T;
    let minX = Math.min(e.x, ex), maxX = Math.max(e.x, ex);
    let minY = Math.min(e.y, ey), maxY = Math.max(e.y, ey);
    for (let k = 0; k < body.length; k += 2) {
      if (body[k] < minX) minX = body[k];
      if (body[k] > maxX) maxX = body[k];
      if (body[k + 1] < minY) minY = body[k + 1];
      if (body[k + 1] > maxY) maxY = body[k + 1];
    }
    const pad = Math.max(rBody, rHead) + P.bodySoft;
    const rContact = rBody - P.pad;
    return {
      id: e.id, name: e.name || e.id, food: e.foodHeld || 0, angle: e.angle, v, vx, vy, x0: e.x, y0: e.y, hx, hy,
      turnRate: maxTurnRate(e.baseRadius, false, false), // can drop boost to turn at the cruise limit
      body, rBody, rBody2: rBody * rBody, rSoft: rBody + P.bodySoft, rHead,
      rHit2: rContact * rContact, rHeadHit: rHead - P.pad,
      minX: minX - pad, maxX: maxX + pad, minY: minY - pad, maxY: maxY + pad,
    };
  }

  // First contact time (Infinity if none within the horizon) and accumulated
  // risk. halves[i] is the border half-size at step i.
  // Interception: live enemies turn ~100° in half a second to cut in front, so a
  // straight-line head is not enough. A path point an enemy head can reach
  // (turn, then run at its current speed) before we get there is risky in
  // proportion to that lead.
  // start (optional, from startMargins): a head that begins inside an
  // obstacle's pad or the hard border margin. There only true contact is a hit
  // until the path first leaves the margin, and depth adds risk; otherwise
  // every candidate is the same step-1 hit and the escape is chosen blind
  // (live: 5 of 7 deaths in one run spent their last 0.2–0.9 s like that).
  function scoreTrajectory(traj, obs, halves, P, start) {
    let risk = 0;
    let borderHit = start ? start.borderHit : P.borderHard;
    const inside = start && start.inside ? start.inside.slice() : null;
    for (let i = 0; i < P.steps; i++) {
      const t = (i + 1) * P.dt;
      const x = traj[2 * i], y = traj[2 * i + 1];
      const gap = halves[i] - Math.max(Math.abs(x), Math.abs(y)) - P.myRadius;
      if (gap < borderHit) return { hitT: t, risk };
      if (gap < P.borderHard) risk += (1 - gap / P.borderHard) * 2 * P.borderRiskW * P.dt;
      else borderHit = P.borderHard;
      if (gap < P.borderSoft) risk += (1 - gap / P.borderSoft) * P.borderRiskW * P.dt;
      for (let j = 0; j < obs.length; j++) {
        const o = obs[j];
        const ix = x - o.hx, iy = y - o.hy;
        const d0 = Math.sqrt(ix * ix + iy * iy);
        if (o.v > 0 && d0 < o.v * t + o.rHead) {
          const turn = Math.abs(normAngle(Math.atan2(iy, ix) - o.angle));
          const lead = t - (turn / o.turnRate + Math.max(0, d0 - o.rHead) / o.v);
          if (lead > 0) risk += Math.min(1, lead / P.interceptSec) * P.interceptW * P.dt;
        }
        if (x < o.minX || x > o.maxX || y < o.minY || y > o.maxY) {
          if (inside) inside[j] = 0;
          continue;
        }
        const b = o.body;
        let d2 = b.length >= 4 ? Infinity : dist2(x, y, b[0], b[1]);
        for (let k = 0; k + 3 < b.length; k += 2) {
          const s2 = pointSegDist2(x, y, b[k], b[k + 1], b[k + 2], b[k + 3]);
          if (s2 < d2) d2 = s2;
        }
        const hx = o.hx + o.vx * t, hy = o.hy + o.vy * t;
        const f2 = pointSegDist2(x, y, o.x0, o.y0, hx, hy);
        if (f2 < d2) d2 = f2;
        const deep = inside !== null && inside[j] === 1;
        if (d2 < (deep ? o.rHit2 : o.rBody2)) return { hitT: t, risk };
        const dHead = Math.hypot(x - hx, y - hy);
        if (dHead < (deep ? o.rHeadHit : o.rHead)) return { hitT: t, risk };
        const dBody = Math.sqrt(d2);
        if (deep) {
          const depth = Math.max(0, o.rBody - dBody) + Math.max(0, o.rHead - dHead);
          if (depth === 0) inside[j] = 0;
          else risk += (depth / P.pad) * 2 * P.bodyRiskW * P.dt;
        }
        if (dBody < o.rSoft) risk += ((o.rSoft - dBody) / (o.rSoft - o.rBody)) * P.bodyRiskW * P.dt;
      }
    }
    return { hitT: Infinity, risk };
  }

  // Which margins the head already starts inside (see scoreTrajectory).
  function startMargins(me, obs, half0, P) {
    let inside = null;
    for (let j = 0; j < obs.length; j++) {
      const o = obs[j];
      if (me.x < o.minX || me.x > o.maxX || me.y < o.minY || me.y > o.maxY) continue;
      const b = o.body;
      let d2 = pointSegDist2(me.x, me.y, o.x0, o.y0, o.hx, o.hy);
      if (b.length < 4) d2 = Math.min(d2, dist2(me.x, me.y, b[0], b[1]));
      for (let k = 0; k + 3 < b.length; k += 2) {
        d2 = Math.min(d2, pointSegDist2(me.x, me.y, b[k], b[k + 1], b[k + 2], b[k + 3]));
      }
      if (d2 < o.rBody2 || dist2(me.x, me.y, o.hx, o.hy) < o.rHead * o.rHead) {
        if (!inside) inside = new Uint8Array(obs.length);
        inside[j] = 1;
      }
    }
    const gap0 = half0 - Math.max(Math.abs(me.x), Math.abs(me.y)) - P.myRadius;
    return { borderHit: gap0 < P.borderHard ? Math.min(0, gap0 - 2) : P.borderHard, inside };
  }

  // Food value the head would pass over (pickup radius eatR).
  function foodAlong(traj, foods, eatR, P) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < P.steps; i++) {
      const x = traj[2 * i], y = traj[2 * i + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    minX -= eatR; maxX += eatR; minY -= eatR; maxY += eatR;
    const r2 = eatR * eatR;
    let v = 0;
    for (const f of foods) {
      if (f.x < minX || f.x > maxX || f.y < minY || f.y > maxY) continue;
      for (let i = 0; i < P.steps; i++) {
        const dx = traj[2 * i] - f.x, dy = traj[2 * i + 1] - f.y;
        if (dx * dx + dy * dy < r2) { v += f.value > 0 ? f.value : 1; break; }
      }
    }
    return v;
  }

  // Value-weighted food clusters on a square grid; `big` is the value carried by
  // pellets worth 3+ (death remains).
  function clusterFood(foods, cell) {
    const cells = new Map();
    for (const f of foods) {
      const key = (Math.floor(f.x / cell) + 4096) * 8192 + (Math.floor(f.y / cell) + 4096);
      let c = cells.get(key);
      if (!c) { c = { sx: 0, sy: 0, value: 0, big: 0, n: 0 }; cells.set(key, c); }
      const v = f.value > 0 ? f.value : 1;
      c.sx += f.x * v; c.sy += f.y * v; c.value += v; c.n += 1;
      if (v >= 3) c.big += v;
    }
    const out = [];
    for (const c of cells.values()) out.push({ x: c.sx / c.value, y: c.sy / c.value, value: c.value, big: c.big, n: c.n });
    return out;
  }

  function etaTo(x, y, angle, tx, ty, speed, turnRate) {
    const turn = Math.abs(normAngle(Math.atan2(ty - y, tx - x) - angle));
    return turn / turnRate + Math.hypot(tx - x, ty - y) / speed;
  }

  function rivalEta(obs, tx, ty, P) {
    let best = Infinity;
    for (const o of obs) {
      const t = etaTo(o.hx, o.hy, o.angle, tx, ty, Math.max(o.v, P.baseSpeed), o.turnRate);
      if (t < best) best = t;
    }
    return best;
  }

  function insideBodyZone(obs, x, y) {
    for (const o of obs) {
      if (x < o.minX || x > o.maxX || y < o.minY || y > o.maxY) continue;
      const b = o.body, r2 = o.rSoft * o.rSoft;
      for (let k = 0; k + 3 < b.length; k += 2) {
        if (pointSegDist2(x, y, b[k], b[k + 1], b[k + 2], b[k + 3]) < r2) return true;
      }
    }
    return false;
  }

  // Cut-off: cross the enemy's straight path at Q ahead of its head so that our
  // body lies across Q when its head arrives. Our head passes Q at tMe and our
  // tail clears it myLen/speed later, so the enemy (arriving at tau) hits our
  // body when need <= tau - tMe <= cover.
  function planCut(me, myLen, o, P, speed) {
    if (!(o.v > 0)) return null;
    const need = o.rHead / o.v + P.cutSafetySec;
    const cover = myLen / speed;
    if (cover <= need) return null;
    const nx = -Math.sin(o.angle), ny = Math.cos(o.angle);
    let best = null;
    for (let tau = 0.4; tau <= 2.2001; tau += 0.1) {
      const qx = o.hx + o.vx * tau, qy = o.hy + o.vy * tau;
      if (Math.max(Math.abs(qx), Math.abs(qy)) > P.half0 - P.borderSoft) break;
      const tMe = P.blind + etaTo(me.x, me.y, me.angle, qx, qy, speed, speed > P.baseSpeed ? P.turnBoost : P.turnCruise);
      const lead = tau - tMe;
      if (lead < need || lead > cover) continue;
      const cross = Math.abs(Math.sin(Math.atan2(qy - me.y, qx - me.x) - o.angle));
      if (cross < 0.55) continue;
      const side = (qx - me.x) * nx + (qy - me.y) * ny >= 0 ? 1 : -1;
      const over = Math.min(myLen * 0.5, 80);
      const quality = cross * Math.min(1, (cover - lead) / 0.4);
      const util = quality / (tMe + 0.6);
      if (!best || util > best.util) {
        best = { x: qx + nx * side * over, y: qy + ny * side * over, qx, qy, tMe, lead, quality, util };
      }
    }
    return best;
  }

  // A spawn escape (S.escape) lasts while the head is less than escapeDoneGap
  // inside the border and the life is younger than escapeMaxSec; once over, it
  // stays over for that life.
  function escapeContinues(gap, sinceSpawnSec, C) {
    return gap < C.escapeDoneGap && sinceSpawnSec < C.escapeMaxSec;
  }

  function chooseGoal(S, obs, P) {
    const me = S.me;
    const vB = P.baseSpeed, vX = P.boostSpeed;
    // Food, remains and cut-offs wait: on the spawn ring they pulled the head back
    // to the wall. Pellets on the way still count (foodAlong in planMove).
    if (S.escape) return { kind: 'escape', x: 0, y: 0, value: 0, eta: Math.hypot(me.x, me.y) / vB, util: 0, wantBoost: false };
    const range2 = P.foodRange * P.foodRange;
    const goals = [];
    const race = (x, y, value) => {
      const eta = P.blind + etaTo(me.x, me.y, me.angle, x, y, vB, P.turnCruise);
      const rival = rivalEta(obs, x, y, P);
      if (rival >= eta) return { eta, win: 1, wantBoost: false };
      const etaBoost = P.blind + etaTo(me.x, me.y, me.angle, x, y, vX, P.turnBoost);
      if (S.boostAllowed && value >= P.boostMinValue && etaBoost < rival) return { eta: etaBoost, win: 0.8, wantBoost: true };
      return { eta, win: 0.25, wantBoost: false };
    };
    for (const c of clusterFood(S.foods, P.clusterCell)) {
      if (dist2(me.x, me.y, c.x, c.y) > range2) continue;
      const gap = P.half0 - Math.max(Math.abs(c.x), Math.abs(c.y));
      if (gap < P.borderHard * 2) continue;
      const r = race(c.x, c.y, c.value);
      let util = (c.value * r.win) / (r.eta + 0.6);
      if (gap < P.borderSoft) util *= gap / P.borderSoft;
      if (insideBodyZone(obs, c.x, c.y)) util *= 0.3;
      const kind = c.big * 2 >= c.value && c.value >= 6 ? 'remains' : 'food';
      goals.push({ kind, x: c.x, y: c.y, value: c.value, eta: r.eta, util: util * P.foodW, wantBoost: r.wantBoost });
    }
    const g = S.golden;
    if (g && (g.phase === 'loose' || g.phase === 'announced')) {
      const r = race(g.x, g.y, P.goldenValue);
      const util = (P.goldenValue * r.win) / (r.eta + 0.6) * (g.phase === 'announced' ? 0.6 : 1);
      goals.push({ kind: 'golden', x: g.x, y: g.y, value: P.goldenValue, eta: r.eta, util, wantBoost: r.wantBoost });
    }
    if (P.aggression > 0 && S.myLen > 0) {
      for (const o of obs) {
        if (dist2(me.x, me.y, o.hx, o.hy) > P.huntRange * P.huntRange) continue;
        // A head whose line runs at us is a threat, not prey (live: both killers
        // in one run were the cut target, lines passing 40–50 u from our head).
        const rx = me.x - o.hx, ry = me.y - o.hy;
        const ux = Math.cos(o.angle), uy = Math.sin(o.angle);
        if (rx * ux + ry * uy > 0 && Math.abs(rx * uy - ry * ux) < 2 * o.rHead) continue;
        let cut = planCut(me, S.myLen, o, P, vB), boost = false;
        if (!cut && S.boostAllowed) { cut = planCut(me, S.myLen, o, P, vX); boost = !!cut; }
        if (!cut) continue;
        const util = (P.aggression * P.cutValueK * (o.food + 10) * cut.quality) / (cut.tMe + 0.6);
        goals.push({ kind: 'cut', x: cut.x, y: cut.y, value: o.food, eta: cut.tMe, util, wantBoost: boost, targetId: o.id, targetName: o.name });
      }
    }
    const prev = S.prevGoal;
    let best = null, bestU = -Infinity;
    for (const goal of goals) {
      let u = goal.util;
      if (prev && prev.kind === goal.kind
          && (goal.kind === 'cut' ? prev.targetId === goal.targetId : dist2(prev.x, prev.y, goal.x, goal.y) < 100 * 100)) {
        u *= P.goalStickiness;
      }
      if (u > bestU) { bestU = u; best = goal; }
    }
    if (best && best.util >= P.minGoalUtil) return best;
    // Nothing worth chasing in view: head for the middle when far out, else hold
    // the current heading and let the risk terms pick the side.
    const r0 = Math.hypot(me.x, me.y);
    if (r0 > P.half0 * 0.35) return { kind: 'roam', x: 0, y: 0, value: 0, eta: r0 / vB, util: 0, wantBoost: false };
    return { kind: 'roam', x: me.x + Math.cos(me.angle) * 400, y: me.y + Math.sin(me.angle) * 400, value: 0, eta: 400 / vB, util: 0, wantBoost: false };
  }

  // S: { me, myLen, enemies, foods, halves, prevCmd, prevBoost, prevGoal,
  //      golden, boostAllowed, escapeBoostAllowed, escape }.
  function planMove(S, P) {
    const me = S.me;
    const obs = [];
    for (const e of S.enemies) obs.push(buildObstacle(e, me.headRadius, P));
    const goal = chooseGoal(S, obs, P);
    const prevCmd = S.prevCmd == null ? me.angle : S.prevCmd;
    const prevSpeed = S.prevBoost ? P.boostSpeed : P.baseSpeed;
    const headings = [];
    for (let k = 0; k < P.headings; k++) headings.push((k / P.headings) * TWO_PI - Math.PI);
    headings.push(Math.atan2(goal.y - me.y, goal.x - me.x), prevCmd, me.angle);
    const traj = new Float64Array(P.steps * 2);
    const d0 = Math.hypot(goal.x - me.x, goal.y - me.y);
    const H = P.steps * P.dt;
    const eatR = me.headRadius + P.foodEatR;
    const start = startMargins(me, obs, S.halves[0], P);
    const progressW = goal.kind === 'escape' ? P.escapeProgressW : P.progressW;
    const evalMove = (a, boost) => {
      simulateHead(me.x, me.y, me.angle, prevCmd, prevSpeed, a, boost ? P.boostSpeed : P.baseSpeed, P, traj, S.blindCmds);
      const sc = scoreTrajectory(traj, obs, S.halves, P, start);
      let dMin = d0;
      for (let i = 0; i < P.steps; i++) {
        const d = Math.hypot(traj[2 * i] - goal.x, traj[2 * i + 1] - goal.y);
        if (d < dMin) dMin = d;
      }
      const progress = (d0 - dMin) / (P.baseSpeed * H);
      const eaten = foodAlong(traj, S.foods, eatR, P);
      let score = progressW * progress + P.foodAlongW * eaten - P.riskW * sc.risk
        - (P.steadyW * Math.abs(normAngle(a - prevCmd))) / Math.PI
        - (boost ? P.boostCostW : 0);
      if (sc.hitT !== Infinity) score -= P.hitPenalty * (2 - sc.hitT / H);
      return { a, boost, score, hitT: sc.hitT, risk: sc.risk, eaten };
    };
    const iCurrent = P.headings + 1; // prevCmd's slot in `headings`
    let best = null, current = null;
    for (let k = 0; k < headings.length; k++) {
      const r = evalMove(headings[k], false);
      if (k === iCurrent) current = r;
      if (!best || r.score > best.score) best = r;
    }
    const unsafe = best.hitT !== Infinity;
    if ((S.boostAllowed && goal.wantBoost) || (S.escapeBoostAllowed && unsafe)) {
      for (let k = 0; k < headings.length; k++) {
        const r = evalMove(headings[k], true);
        if (k === iCurrent && S.prevBoost) current = r;
        if (r.score > best.score) best = r;
      }
    }
    // Two near-equal escapes chosen alternately cancel out on the server (it turns
    // toward each in turn), so the current command stands unless clearly beaten.
    if (current && best !== current && best.score < current.score + P.switchMargin) best = current;
    return {
      heading: normAngle(best.a), boost: best.boost, goal, hitT: best.hitT, risk: best.risk,
      eaten: best.eaten, unsafe: best.hitT !== Infinity, horizon: H, obstacles: obs.length,
    };
  }

  // ===================== Black box ========================================
  // Last ~3 s of ticks, attached to each death (memory only, last 10 deaths).
  const TRACE_TICKS = 60;
  const traceRing = [];
  const deathTraces = [];
  function recordTrace(nowMs, me, enemies, plan) {
    const near = [];
    for (const e of enemies) {
      const body = bodyPolyline(e);
      let b2 = Infinity;
      for (let k = 0; k + 3 < body.length; k += 2) {
        const d = pointSegDist2(me.x, me.y, body[k], body[k + 1], body[k + 2], body[k + 3]);
        if (d < b2) b2 = d;
      }
      const dh = Math.hypot(e.x - me.x, e.y - me.y);
      near.push([e.name || e.id, Math.round(e.x), Math.round(e.y), +e.angle.toFixed(2), Math.round(dh),
        Number.isFinite(b2) ? Math.round(Math.sqrt(b2)) : null, e.isBoosting ? 1 : 0, e.foodHeld, +(e.baseRadius || 0).toFixed(1)]);
    }
    near.sort((a, b) => Math.min(a[4], a[5] ?? Infinity) - Math.min(b[4], b[5] ?? Infinity));
    traceRing.push({
      t: nowMs, x: Math.round(me.x), y: Math.round(me.y), a: +me.angle.toFixed(2), r: +me.headRadius.toFixed(1),
      cmd: +plan.heading.toFixed(2), b: plan.boost ? 1 : 0, m: state.mode,
      g: plan.goal.kind + (plan.goal.targetName ? ':' + plan.goal.targetName : ''),
      s: plan.hitT === Infinity ? null : +plan.hitT.toFixed(2), risk: +plan.risk.toFixed(2), st: +(state.staleSec || 0).toFixed(2),
      e: near.slice(0, 4),
    });
    if (traceRing.length > TRACE_TICKS) traceRing.shift();
  }
  function sealDeathTrace(reason) {
    deathTraces.push({ at: Date.now(), reason, rttMs: state.rttMs, ticks: traceRing.splice(0) });
    if (deathTraces.length > 10) deathTraces.shift();
  }

  // ===================== Decision (live) ==================================
  // staleSec: how long our own position has gone without an update beyond one
  // server tick; the server kept executing our commands meanwhile.
  function plannerParams(me, rttMs, leader, half0, staleSec = 0) {
    const rtt = Number.isFinite(rttMs) && rttMs > 0 ? rttMs / 1000 : 0.2;
    const dt = CFG.stepSec;
    // Live: our observed heading follows the command sent RTT + ~0.1 s earlier
    // (bot view 600–700 ms, wire 600–800 ms, at RTT 536–621 ms).
    const blind = clamp(rtt + 0.1, 0.15, 1.0) + clamp(staleSec, 0, 1);
    const viewLag = clamp(rtt / 2 + 0.1, 0.1, 0.6);
    return {
      dt, blind, viewLag, steps: Math.ceil((blind + CFG.horizonSec) / dt),
      baseSpeed: World.baseSpeed, boostSpeed: World.boostSpeed,
      turnCruise: maxTurnRate(me.baseRadius, false, true), turnBoost: maxTurnRate(me.baseRadius, true, true),
      myRadius: me.headRadius, pad: CFG.safetyPad + (leader ? CFG.leaderPadExtra : 0),
      bodySoft: CFG.bodySoft, interceptW: CFG.interceptW, interceptSec: CFG.interceptSec,
      switchMargin: CFG.switchMargin, goalStickiness: 1.5,
      borderSoft: CFG.borderSoft, borderHard: CFG.borderHard, half0,
      headings: CFG.headings,
      foodRange: CFG.foodRange, clusterCell: 80, foodEatR: 12, boostMinValue: CFG.boostMinValue,
      aggression: CFG.aggression * (leader ? CFG.leaderAggressionMul : 1),
      cutSafetySec: CFG.cutSafetySec, huntRange: 520, cutValueK: 0.35,
      goldenValue: CFG.goldenBallValue, minGoalUtil: 0.2,
      foodW: 1, progressW: 1, escapeProgressW: CFG.escapeProgressW, foodAlongW: 0.06, riskW: leader ? 1.4 : 1, steadyW: 0.25,
      boostCostW: 0.15, hitPenalty: 20, bodyRiskW: 2, borderRiskW: 1.5,
    };
  }

  function readRttMs() {
    const m = window.wsManager;
    try {
      const v = m && typeof m.getPing === 'function' ? m.getPing() : null;
      return Number.isFinite(v) && v > 0 ? v : null;
    } catch (_) { return null; }
  }

  function decide() {
    const me = LocalPlayer();
    state.enemyCount = EntityList.size - (me ? 1 : 0);
    state.foodCount = FoodList.size;
    state.myFood = me ? me.foodHeld : 0;
    if (me && state.myFood > state.peakFood) state.peakFood = state.myFood;
    if (!me) {
      state.mode = 'idle';
      return null;
    }
    const t0 = perfNow();
    const nowMs = Date.now();
    const half = arenaHalf(nowMs);
    World.effectiveHalf = half;

    // Spawn escape: decided once per life from where it began (live, the first
    // border_state arrives with the welcome: p50 1 ms, max 443 ms after it).
    if (!state.spawnPos) state.spawnPos = { x: me.x, y: me.y };
    if (state.spawnGap === null && World.border.active) {
      state.spawnGap = half - Math.max(Math.abs(state.spawnPos.x), Math.abs(state.spawnPos.y));
      state.escaping = state.spawnGap < CFG.escapeStartGap;
    }
    const gapNow = half - Math.max(Math.abs(me.x), Math.abs(me.y));
    if (state.escaping && !escapeContinues(gapNow, (nowMs - state.lifeStartAt) / 1000, CFG)) state.escaping = false;

    const lobby = lobbyFoodRank(me);
    state.foodRank = lobby.rank;
    state.lobbySize = lobby.total;
    const lb = World.leaderboard;
    state.lbRank = nowMs - lb.at < 15000 ? leaderboardRank(lb.top, me.id, me.foodHeld) : null;
    state.isLeader = state.lbRank != null ? state.lbRank === 1 : lobby.isLeader;
    if (state.isLeader) state.wasLeaderThisRound = true;

    // Positions older than one server tick (live: 400–1000 ms receive gaps are
    // routine at ~600 ms RTT). Enemies are dead-reckoned along their heading;
    // for us the blind window grows and replays the commands we sent meanwhile.
    const tickSec = 1 / (World.tickRate || 20);
    const staleOf = (s) => clamp((nowMs - s.movedAt) / 1000 - tickSec, 0, 1);
    const enemies = [];
    for (const [id, s] of EntityList) {
      noteMotion(s, nowMs);
      if (id === me.id) continue;
      s.staleSec = staleOf(s);
      enemies.push(s);
    }
    state.staleSec = staleOf(me);

    const rtt = readRttMs();
    state.rttMs = rtt === null ? null : Math.round(rtt);
    const P = plannerParams(me, rtt, state.isLeader, half, state.staleSec);
    const halves = new Float64Array(P.steps);
    const b = World.border;
    for (let i = 0; i < P.steps; i++) {
      halves[i] = b.active ? projectBorderHalf(b, (nowMs - b.at) / 1000 + (i + 1) * P.dt) : World.halfSize;
    }
    const hist = state.cmdHistory;
    while (hist.length && nowMs - hist[0].t > 3000) hist.shift();
    const boostReady = CFG.boostEnabled && me.foodHeld >= CFG.boostMinFood && nowMs - World.boostDeniedAt > 3000;
    const plan = planMove({
      me, myLen: polylineLength(bodyPolyline(me)), enemies, foods: [...FoodList.values()], halves,
      prevCmd: state.cmdHeading, prevBoost: state.cmdBoost, prevGoal: state.goal, golden: World.golden,
      blindCmds: blindCommands(hist, nowMs, P, me.angle, !!me.isBoosting),
      boostAllowed: boostReady && state.boostDuty < CFG.boostDuty, escapeBoostAllowed: boostReady,
      escape: state.escaping,
    }, P);

    hist.push({ t: nowMs, a: plan.heading, boost: plan.boost });
    state.cmdHeading = plan.heading;
    state.cmdBoost = plan.boost;
    state.boostDuty += ((plan.boost ? 1 : 0) - state.boostDuty) / (5 * CFG.tickHz);
    state.heading = plan.heading;
    state.goal = plan.goal;
    state.safeT = plan.hitT === Infinity ? plan.horizon : plan.hitT;
    state.risk = plan.risk;
    state.mode = plan.unsafe ? 'evade' : plan.goal.kind;
    state.planMs = +(perfNow() - t0).toFixed(2);
    state.lastAlive = {
      at: nowMs, food: me.foodHeld, lbRank: state.lbRank, foodRank: lobby.rank, lobbySize: lobby.total,
      edgeGap: Math.round(half - Math.max(Math.abs(me.x), Math.abs(me.y))), mode: state.mode,
      goal: plan.goal.kind, safeT: +state.safeT.toFixed(2), snakes: EntityList.size,
    };
    recordTrace(nowMs, me, enemies, plan);
    return { dx: Math.cos(plan.heading), dy: Math.sin(plan.heading), boost: plan.boost, mode: state.mode };
  }

  // ===================== Pointer fallback =================================
  // Used before the local snake is known, and when no input channel is open.
  function steerPointer(dx, dy) {
    const c = document.getElementById('game');
    if (!c) return;
    const r = c.getBoundingClientRect();
    const cx = r.left + r.width / 2 + dx * 280;
    const cy = r.top + r.height / 2 + dy * 280;
    const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy,
                   pointerType: 'mouse', pointerId: 1, isPrimary: true };
    c.dispatchEvent(new PointerEvent('pointermove', opts));
    c.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
  }

  // ===================== HUD overlay ====================================
  let hudEl = null;
  function ensureHud() {
    if (!CFG.hudEnabled) {
      if (hudEl) hudEl.style.display = 'none';
      return null;
    }
    if (hudEl && document.contains(hudEl)) {
      hudEl.style.display = 'block';
      return hudEl;
    }
    hudEl = document.createElement('div');
    hudEl.id = 'vr-bot-hud';
    hudEl.style.cssText = [
      'position:fixed', 'left:10px', 'bottom:10px', 'z-index:2147483646',
      'font:11px/1.4 ui-monospace,Consolas,monospace', 'color:#b8ffd9',
      'padding:7px 9px', 'background:rgba(0,14,10,.82)',
      'border:1px solid rgba(0,220,150,.4)', 'border-radius:7px',
      'pointer-events:none', 'white-space:pre', 'max-width:300px',
      'box-shadow:0 2px 12px rgba(0,0,0,.45)',
    ].join(';');
    (document.body || document.documentElement).appendChild(hudEl);
    return hudEl;
  }

  function updateHud() {
    const el = ensureHud();
    if (!el || !window.__vrBot) return;
    const on = CFG.enabled ? 'ON' : 'OFF';
    if (state.gate) {
      el.textContent = `ViperBot v${BOT_VERSION} ${on}  ·  PAUSED\n${state.gate}\nactive play is limited to zero-stake demo arenas`;
      return;
    }
    const s = window.__vrBot.status();
    const g = state.goal;
    const goalLine = g
      ? `${g.kind}${g.value ? ` v=${Math.round(g.value)}` : ''}${Number.isFinite(g.eta) ? `  eta ${g.eta.toFixed(1)}s` : ''}`
      : '—';
    el.textContent = [
      `ViperBot v${BOT_VERSION} ${on}  ·  ${s.mode}${state.cmdBoost ? '  BOOST' : ''}`,
      `food ${s.myFood ?? 0} (peak ${state.peakFood})  lb #${state.lbRank ?? '—'}  kills ${state.kills}`,
      `goal ${goalLine}`,
      `safe ${state.safeT.toFixed(1)}s  risk ${state.risk.toFixed(2)}  rtt ${state.rttMs ?? '—'}  plan ${state.planMs}ms`,
      `arena ${s.arenaHalf ?? '—'}  gap ${s.edgeGap ?? '—'}  snakes ${s.snakes}  pellets ${s.foods}`,
    ].join('\n');
  }

  // ===================== Death / requeue ==================================
  let requeueAt = 0;
  // Exactly one click: the play-again handler is async (tears down and rejoins)
  // and must not run twice.
  function tapButton(btn) {
    const r = btn.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const o = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y,
                button: 0, buttons: 1, pointerType: 'mouse', pointerId: 1, isPrimary: true };
    try { btn.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (_) {}
    try { btn.dispatchEvent(new MouseEvent('mousedown', o)); } catch (_) {}
    try { btn.dispatchEvent(new PointerEvent('pointerup', o)); } catch (_) {}
    try { btn.dispatchEvent(new MouseEvent('mouseup', o)); } catch (_) {}
    try { btn.click(); } catch (_) {}
  }
  function deathReasonFromText(txt) {
    const m = txt.match(/DIED\s*-\s*([^\n]+)/i);
    if (m) return m[1].trim();
    if (/HIT BOUNDARY/i.test(txt)) return 'HIT BOUNDARY';
    if (/KILLED BY/i.test(txt)) return (txt.match(/KILLED BY\s+([^\n]+)/i) || [])[1]?.trim() || 'KILLED';
    if (/CONNECTION LOST/i.test(txt)) return 'CONNECTION LOST';
    return 'unknown';
  }

  // The death screen clears EntityList before this runs, so the entry is built
  // from the last alive tick (state.lastAlive).
  function logDeath(txt) {
    const reason = deathReasonFromText(txt);
    const la = state.lastAlive || {};
    const entry = {
      at: new Date().toISOString(),
      reason,
      mode: la.mode || state.mode,
      goal: la.goal || null,
      myFood: la.food ?? state.myFood,
      peakFood: state.peakFood,
      lifeSec: la.at && state.lifeStartAt ? +((la.at - state.lifeStartAt) / 1000).toFixed(1) : null,
      kills: state.kills,
      lbRank: la.lbRank ?? null,
      foodRank: la.foodRank ?? null,
      lobbySize: la.lobbySize ?? null,
      wasLeader: state.wasLeaderThisRound,
      edgeGap: la.edgeGap ?? null,
      safeT: la.safeT ?? null,
      snakes: la.snakes ?? null,
      rttMs: state.rttMs,
      cfg: Object.fromEntries(TUNE_KEYS.map((k) => [k, CFG[k]])),
    };
    try {
      const arr = JSON.parse(localStorage.getItem(DEATH_LOG_KEY) || '[]');
      arr.push(entry);
      while (arr.length > CFG.deathLogMax) arr.shift();
      localStorage.setItem(DEATH_LOG_KEY, JSON.stringify(arr));
    } catch (_) {}
    recordRoundEnd(entry);
    sealDeathTrace(reason);
    state.peakFood = 0;
    autoTuneFromDeaths();
  }

  function classifyDeath(reason) {
    const r = String(reason || '').toUpperCase();
    if (/BOUNDARY|BORDER|EDGE/.test(r)) return 'boundary';
    if (/KILLED|KILL/.test(r)) return 'player';
    if (/CONNECTION|UNREACHABLE|LOST/.test(r)) return 'net';
    return 'other';
  }

  function clampCfg(key, value) {
    const b = CFG_BOUNDS[key];
    if (!b) return value;
    return Math.min(b[1], Math.max(b[0], value));
  }

  function median(xs) {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // Every death in a kill game is eventually a player kill, so the kill rate
  // alone is no signal; short lives are. Rows without lifeSec (pre-4.0) only
  // count toward the boundary rule.
  function autoTuneFromDeaths() {
    if (!CFG.autoTuneEnabled) return null;
    let rows;
    try { rows = JSON.parse(localStorage.getItem(DEATH_LOG_KEY) || '[]'); } catch { return null; }
    const recent = rows.slice(-12);
    if (recent.length < 3) return null;

    const counts = { boundary: 0, player: 0, net: 0, other: 0 };
    for (const d of recent) counts[classifyDeath(d.reason)]++;

    const n = recent.length;
    const changes = [];
    const nudge = (key, delta) => {
      const prev = CFG[key];
      const next = +clampCfg(key, prev + delta).toFixed(3);
      if (next !== prev) {
        CFG[key] = next;
        changes.push({ key, from: prev, to: next });
      }
    };

    const lives = recent.map((d) => d.lifeSec).filter((v) => Number.isFinite(v));
    const peaks = recent.filter((d) => Number.isFinite(d.lifeSec)).map((d) => d.peakFood || 0);
    const medLife = lives.length >= 3 ? median(lives) : null;
    const medPeak = peaks.length >= 3 ? median(peaks) : null;

    if (counts.boundary / n >= 0.25) nudge('borderSoft', 20);
    if (medLife !== null && medLife < 45 && counts.player / n >= 0.5) {
      nudge('safetyPad', 1);
      nudge('interceptW', 0.1);
      nudge('aggression', -0.05);
    } else if (medLife !== null && medLife >= 90 && medPeak !== null && medPeak < 120) {
      nudge('aggression', 0.05);
    }

    if (!changes.length) return { counts, changes, recent: recent.length, medLife, medPeak };

    const snapshot = {
      at: new Date().toISOString(),
      counts,
      changes,
      cfg: Object.fromEntries(TUNE_KEYS.map((k) => [k, CFG[k]])),
    };
    try { localStorage.setItem(CFG_SNAPSHOT_KEY, JSON.stringify(snapshot)); } catch (_) {}
    console.log('[ViperBot] autoTune', snapshot);
    return snapshot;
  }

  // Requeue only into a free replay: "Play Again · Free", or a bare "Play Again"
  // in a demo session. "Play Again · <fee>" charges an entry fee: never clicked.
  // innerText case follows CSS text-transform, so matching is case-insensitive.
  function isFreeReplayLabel(text, isDemo) {
    const t = String(text || '').trim().replace(/\s+/g, ' ');
    if (/^play again ?· ?free$/i.test(t)) return true;
    return !!isDemo && /^play again$/i.test(t);
  }
  const IS_DEMO_SESSION = /[?&]demo=true(&|$)/i.test(location.search);

  // Active play is limited to zero-stake demo arenas: in a paid arena every
  // pellet is backed by other players' entry fees (economics_info, server_caps).
  // Live demo socket: wss://01tech-game-sa-0usd-03.tunlgrid.com. '' = allowed.
  const ZERO_STAKE_HOST = /(^|[.-])0usd([.-]|$)/i;
  function stakeGate(isDemo, entryFee, wsUrl) {
    if (!isDemo) return 'not a demo session';
    if (entryFee !== null && entryFee !== undefined && !(entryFee <= 0)) return 'arena has an entry fee';
    if (wsUrl) {
      let host = '';
      try { host = new URL(wsUrl).hostname; } catch (_) { return 'unrecognized arena'; }
      if (!ZERO_STAKE_HOST.test(host)) return 'not a zero-stake arena';
    }
    return '';
  }

  function gameSocketUrl() {
    const m = window.wsManager;
    const ws = (m && m.ws) || activeWs();
    return ws && typeof ws.url === 'string' ? ws.url : '';
  }

  function checkDeath() {
    const txt = (document.body && document.body.innerText || '').slice(0, 500);
    if (/OUT OF FREE TRIES|INSUFFICIENT BALANCE|TOURNAMENT ERROR|ACTIVE SESSION/i.test(txt)) {
      CFG.enabled = false; return;
    }
    if (/YOU DIED|CONNECTION LOST|Game could not start|demo session has ended/i.test(txt)) {
      if (!World.deathLatched) {
        World.deathLatched = true; // re-armed by onSpawnSession() on the next welcome
        logDeath(txt);
      }
      EntityList.clear(); FoodList.clear(); World.localId = null; World.spawnHeading = null;
      if (Date.now() - requeueAt > 2200) {
        requeueAt = Date.now();
        // Two overlays carry a play-again button; the success overlay's is hidden.
        const btn = Array.from(document.querySelectorAll('button'))
          .find((b) => b.offsetParent !== null && !b.disabled && isFreeReplayLabel(b.innerText, IS_DEMO_SESSION));
        if (btn) tapButton(btn);
      }
    }
  }

  // ===================== Main loop ========================================
  function tick() {
    state.frame++;
    if (!CFG.enabled) return;
    state.gate = stakeGate(IS_DEMO_SESSION, World.entryFee, gameSocketUrl());
    if (state.gate) {
      World.desiredValid = false;
      World.desiredBoost = false;
      state.mode = 'paused';
      if (state.frame % 3 === 0) updateHud();
      return;
    }
    syncFromGameSnakes();
    pruneStaleEntities(Date.now());
    const cmd = decide();
    if (cmd) {
      // Publish the steering target for the outgoing-input hijack to apply to
      // the client's own frames. Only send our own frame when the client is not
      // currently emitting input (e.g. pre-spawn/odd input mode), so we never
      // reintroduce a second competing sequence stream.
      World.desiredDx = cmd.dx;
      World.desiredDy = cmd.dy;
      World.desiredBoost = !!cmd.boost;
      World.desiredValid = true;
      World.spawnHeading = null;
      const clientDriving = World.sawGameInput && (Date.now() - World.lastGameInputAt < 500);
      if (!clientDriving) {
        const sent = sendClientInput(cmd.dx, cmd.dy, cmd.boost)
                  || sendBinaryInput(cmd.dx, cmd.dy, cmd.boost)
                  || sendJsonInput(cmd.dx, cmd.dy, cmd.boost);
        if (!sent) steerPointer(cmd.dx, cmd.dy);
      }
    } else {
      // No local snake yet: stop steering the client's frames with a stale
      // direction, and optionally wander via pointer until EntityList is live.
      World.desiredValid = false;
      if (CFG.useVisionFallback) {
        const a = state.heading || 0;
        steerPointer(Math.cos(a), Math.sin(a));
        state.heading = a + 0.05;
      }
    }
    if (state.frame % CFG.tickHz === 0) checkDeath();
    if (state.frame % 3 === 0) updateHud();
  }

  setInterval(() => { if (CFG.enabled) tick(); }, 1000 / CFG.tickHz);

  // ===================== Control surface =================================
  window.__vrBot = {
    version: BOT_VERSION,
    cfg: CFG,
    world: World,
    EntityList,
    FoodList,
    state,
    // Pure helpers, exposed for offline checks.
    pure: {
      applyBorderState, projectBorderHalf, edgeFraction, isFreeReplayLabel, applyWelcomeCfg,
      pointSegDist2, bodyPolyline, polylineLength, maxTurnRate, simulateHead, blindCommands, buildObstacle, scoreTrajectory,
      startMargins, foodAlong, clusterFood, planCut, escapeContinues, spawnHeadingOf, chooseGoal, planMove, leaderboardRank, stakeGate,
      applyGoldenBall, parseLeaderboardTop, normAngle,
    },
    plannerParams,
    on: () => { CFG.enabled = true; },
    off: () => { CFG.enabled = false; },
    deaths: () => {
      try { return JSON.parse(localStorage.getItem(DEATH_LOG_KEY) || '[]'); } catch { return []; }
    },
    clearDeaths: () => { try { localStorage.removeItem(DEATH_LOG_KEY); } catch (_) {} },
    // Per death: last ~3 s of ticks. e = [name, x, y, angle, headDist, bodyDist, boost, food, baseRadius].
    deathTraces: () => deathTraces.slice(),
    toggleHud: () => { CFG.hudEnabled = !CFG.hudEnabled; updateHud(); return CFG.hudEnabled; },
    deathSummary: () => {
      const rows = window.__vrBot.deaths();
      const by = {};
      for (const r of rows) by[r.reason] = (by[r.reason] || 0) + 1;
      return { total: rows.length, byReason: by, last: rows[rows.length - 1] || null };
    },
    autoTune: () => autoTuneFromDeaths(),
    resetCfg: () => {
      for (const k of TUNE_KEYS) CFG[k] = CFG_DEFAULTS[k];
      try { localStorage.removeItem(CFG_SNAPSHOT_KEY); } catch (_) {}
      return Object.fromEntries(TUNE_KEYS.map((k) => [k, CFG[k]]));
    },
    lastTune: () => {
      try { return JSON.parse(localStorage.getItem(CFG_SNAPSHOT_KEY) || 'null'); } catch { return null; }
    },
    sessionStats: () => {
      const s = getSession();
      const rounds = s.rounds || 0;
      const pct = (k) => (rounds ? `${(((s.byClass[k] || 0) / rounds) * 100).toFixed(1)}%` : '0%');
      const avgPeak = rounds ? +(s.sumPeak / rounds).toFixed(1) : 0;
      return {
        startedAt: s.startedAt,
        rounds,
        bestPeakFood: s.bestPeak || 0,
        avgPeakFood: avgPeak,
        pctBoundary: pct('boundary'),
        pctPlayer: pct('player'),
        pctNet: pct('net'),
        pctOther: pct('other'),
        leaderDeaths: s.leaderDeaths || 0,
        leaderDeathRate: rounds ? `${(((s.leaderDeaths || 0) / rounds) * 100).toFixed(1)}%` : '0%',
        kills: s.kills || 0,
        avgLifeSec: rounds ? +((s.sumLifeSec || 0) / rounds).toFixed(1) : 0,
        recentPeaks: (s.peaks || []).slice(-10),
      };
    },
    clearSession: () => { try { localStorage.removeItem(SESSION_KEY); } catch (_) {} },
    status: () => {
      const me = LocalPlayer();
      const enemies = [];
      if (!me && onDeathScreen()) {
        return {
          enabled: CFG.enabled,
          mode: 'dead',
          frame: state.frame,
          ws: !!(activeWs() && activeWs().readyState === 1),
          localId: null,
          myFood: 0,
          snakes: 0,
          foods: 0,
          gameSnakes: window.gameSnakes ? window.gameSnakes.size : null,
          entitySource: 'none',
          nearestEnemies: [],
        };
      }
      for (const [id, s] of EntityList) {
        if (me && id === me.id) continue;
        enemies.push({
          id: id.slice(0, 8), name: s.name, x: Math.round(s.x), y: Math.round(s.y),
          food: s.foodHeld, r: Math.round(s.headRadius),
          d: me ? Math.round(hypot(s.x - me.x, s.y - me.y)) : null,
        });
      }
      enemies.sort((a, b) => (a.d ?? 0) - (b.d ?? 0));
      const half = arenaHalf(Date.now());
      const g = state.goal;
      return {
        enabled: CFG.enabled,
        gate: state.gate || null,
        mode: state.mode,
        frame: state.frame,
        ws: !!(activeWs() && activeWs().readyState === 1),
        inputMode: (World.sawGameInput && Date.now() - World.lastGameInputAt < 500)
          ? 'hijack' : (World.desiredValid ? 'direct' : 'idle'),
        localId: World.localId,
        myFood: me ? me.foodHeld : 0,
        myPos: me ? [Math.round(me.x), Math.round(me.y)] : null,
        myAngle: me ? (me.angle * 180 / Math.PI).toFixed(1) : null,
        heading: ((state.heading * 180 / Math.PI) % 360).toFixed(1),
        boost: state.cmdBoost,
        goal: g ? { kind: g.kind, value: Math.round(g.value || 0), eta: Number.isFinite(g.eta) ? +g.eta.toFixed(2) : null } : null,
        safeT: +state.safeT.toFixed(2),
        risk: +state.risk.toFixed(3),
        rttMs: state.rttMs,
        planMs: state.planMs,
        staleSec: +state.staleSec.toFixed(2),
        lbRank: state.lbRank,
        isLeader: state.isLeader,
        kills: state.kills,
        edgeDist: me ? edgeFraction(me.x, me.y, half).toFixed(2) : null,
        edgeGap: me ? Math.round(half - Math.max(Math.abs(me.x), Math.abs(me.y))) : null,
        spawnGap: state.spawnGap === null ? null : Math.round(state.spawnGap),
        escaping: state.escaping,
        heldFrames: World.heldFrames,
        passedFrames: World.passedFrames,
        worldHalf: World.halfSize,
        arenaHalf: Math.round(half),
        border: World.border.active ? {
          half: Math.round(projectBorderHalf(World.border, (Date.now() - World.border.at) / 1000)),
          target: World.border.target, speed: World.border.speed,
          pending: World.border.pending || null, startsIn: World.border.startsIn,
        } : null,
        snakes: EntityList.size,
        foods: FoodList.size,
        gameSnakes: window.gameSnakes ? window.gameSnakes.size : null,
        entitySource: (window.gameSnakes && window.gameSnakes.size > 0)
          ? 'debug'
          : (World.lastMsgAt > Date.now() - 2000 ? 'ws' : 'none'),
        foodRank: state.foodRank || null,
        lobbySize: state.lobbySize || null,
        session: (() => {
          const ses = getSession();
          return ses.rounds ? { rounds: ses.rounds, bestPeak: ses.bestPeak } : null;
        })(),
        nearestEnemies: enemies.slice(0, 5),
      };
    },
  };

  loadPersistedCfg();

  window.__vrBotReady = true;
  bindWs(window.__vrGameWs);
  window.__vrDrainFrames();

  console.log(`[ViperBot v${BOT_VERSION}] __vrBot.status()  __vrBot.deathSummary()  __vrBot.autoTune()`);
})();
