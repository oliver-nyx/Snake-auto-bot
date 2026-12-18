# Viper Royale Bot

Tampermonkey userscript that auto-plays the [Viper Royale](https://play.01tech.viperroyale.com/) **demo** (1win casino → *Demo mode*). It reads game state from the WebSocket stream and the client's own `wsManager`/`gameSnakes` bridge, and steers by rewriting the client's own binary input frames (`0x49`).

**Deliverable:** [`viper-royale-bot.user.js`](viper-royale-bot.user.js) (v4.2.2)

**Demo arenas only.** The bot plays only when the game frame is a `demo=true` session, the game socket is a zero-stake arena (`…-0usd-…` host), and `economics_info.entry_fee` is 0. Anywhere else it pauses (HUD: `PAUSED`, `status().gate` gives the reason) and leaves input to the player. In paid arenas every pellet is backed by other players' entry fees.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or Violentmonkey).
2. Create a new script and paste the full contents of `viper-royale-bot.user.js`.
3. Confirm metadata includes:
   - `@match https://play.01tech.viperroyale.com/*`
   - `@run-at document-start` (required so the WebSocket hook runs before the game connects)
4. Open `https://1win.com/casino/play/v_viperroyale:viperroyale` and click **Demo mode** (no account needed).

## Verify

Open DevTools console in the game frame during a live round:

```js
__vrBot.status()
```

Expected while alive:

- `gate: null` (a string means paused, with the reason)
- `ws: true`, `localId` set, `snakes` / `foods` > 0
- `inputMode: 'hijack'` — the bot is steering the client's own input frames
- `worldHalf: 3000` (map), `border: { half, target, … }` (live, shrinking), `edgeGap` (distance to the wall)
- `mode`: `food` / `remains` / `cut` / `golden` / `roam`, or `evade` when no move is collision-free
- `goal`, `boost`, `safeT` (collision-free seconds on the chosen move), `risk`, `lbRank` (lobby-wide), `kills`, `rttMs`, `planMs`

HUD (bottom-left): mode, boost, food/peak, leaderboard rank, kills, goal, safety, RTT, planner cost — toggle with `__vrBot.toggleHud()`.

## Console API

| Call | Purpose |
|------|--------|
| `__vrBot.status()` | Live state snapshot |
| `__vrBot.on()` / `__vrBot.off()` | Enable / disable bot |
| `__vrBot.cfg` | Runtime config (tunable) |
| `__vrBot.deathSummary()` | Death counts by reason |
| `__vrBot.deaths()` | Full death log array |
| `__vrBot.clearDeaths()` | Clear death log |
| `__vrBot.autoTune()` | Run death-based tuning |
| `__vrBot.lastTune()` | Last auto-tune snapshot |
| `__vrBot.resetCfg()` | Reset tuned knobs to defaults |
| `__vrBot.sessionStats()` | Rounds, avg/best peak food, avg life, kills, death % breakdown |
| `__vrBot.clearSession()` | Reset session counters |
| `__vrBot.pure` | Pure helpers: planner (`planMove`, `chooseGoal`, `planCut`, `scoreTrajectory`, `simulateHead`, …), border projection, `stakeGate`, leaderboard rank |
| `__vrBot.plannerParams(me, rttMs, leader, half)` | Planner parameters as the live tick builds them |

Death log key: `localStorage.__vrBotDeathLog`  
Tuned cfg snapshot: `localStorage.__vrBotCfgSnapshot` (restored on reload when `autoTuneEnabled` is true)

## Build and test

```bash
npm install        # dev dependency: playwright-core (drives your installed Chrome)
npm run build      # dist/bot-iife.js — naked IIFE for injection
npm test           # offline: build + input-hijack + v3.4/gate checks + planner scenarios + wire decoders + tracks
npm run live       # live 1win demo session (default 240 s): see below
npm run sim        # offline closed-loop planner check under the measured ~0.7 s input lag
npm run tracks     # offline analysis of all live captures (players' movement, motion model, predictors)
```

`npm run sim` replays the planner against a 20 Hz truth model: moving enemies with trailing bodies, food, a square border, and the live-measured physics (radius from food, turn limit by size and boost). The bot sees 0.4 s old snapshots and its commands land 0.3 s later. It compares the old latency model with the current one over the same seeds: `node scripts/latency-sim.js [seeds] [seconds]`. Environment options:

- `UP` / `VIEW` / `RTT` / `VARIANTS`: latency settings and which variants to run.
- `BOT`: another build to load (old vs new build A/B).
- `ME_FOOD`: our snake's food at spawn.
- `PHYS=cfg`: the old 6.09 rad/s world.
- `SPAWN=ring`: every life starts like a live ring spawn, 180 u inside a random wall and facing the centre, with `FRESH` (default 4) new snakes beside it. It also prints per-life escape time, food in the first 30 s, deaths under 20 s, and distance from the wall at 5 s and 10 s. The spawn escape is off by default; `ESC_START=300` turns it on, and variant `noEscape` forces it off. `ESC_W` overrides `escapeProgressW`; `ATTACK` sets how often enemies swerve at us (per tick, default 0.01).

`npm run live` opens the 1win page in headless Chrome, clicks **Demo mode**, injects `dist/bot-iife.js` into the game frame at document-start, and measures from the network layer:

- input frames per connection (sequence duplicates / reordering),
- whether each on-wire input frame carries the bot's direction,
- the server-reported heading of our snake (decoded from legacy `'T'` frames) vs the bot's and the client's input at lags 0–1500 ms,
- border tracking, ghost entities, hook health, death → requeue cycles,
- play outcome (`play`): life lengths, peak food, lobby rank (from `leaderboard`), kills and our deaths decoded from the wire's `'K'` frames, boost share, planner cost,
- network stalls (`play.stalls`): per-connection receive and send gaps over 250 ms, and the largest staleness of our own position the bot saw.

Output: `live-out/live-report.json`, `live-out/live-samples.json`, screenshots. Pass a duration in ms: `node scripts/live-demo.js 120000`.

`VIDEO=1` also records the page, including the bot's HUD, to `live-out/video/run-<UTC time>.webm` (1600×900, VP9).
- **Frame rate.** The default is 12 fps; `VIDEO_FPS` overrides it.
  - Playwright encodes on one thread and queues frames that it cannot encode yet. At 25 fps, this machine encoded at about half real time.
  - The page is closed only once that queue is empty. To stop play at the end of the run, the harness removes the game frame first.
  - `report.video.closeWaitS` is the time spent closing.
- **Demo prompt.** While recording, the harness clicks **Stay in demo** on 1win's "You're in demo mode" prompt, which otherwise covers our snake. The times are in `report.video.demoPromptsDismissedS`.
- **Video time.** `report.video.offsetS` is the point in the video where the bot's run starts. A report time `tS` is at `tS + offsetS` in the video.
- **Timing figures.** The recording loads the CPU, so the stall and lag figures from a video run are not comparable with those from an ordinary run.

### Captures and player tracks

Every `npm run live` also writes a lossless capture of all game-socket frames, both directions, to `live-out/captures/cap-<UTC time>.jsonl.gz` (about 0.7 MB per 6 minutes). The format is described in `scripts/lib/capture.js`. The socket URL is stored without its session token. Captures stay local (`live-out/` is gitignored); they contain the demo lobby's in-game nicknames.

`npm run tracks` (or `node scripts/tracks.js <capture …>`) rebuilds every visible player's track from the captures. It writes `live-out/tracks-summary.json` and prints:

- **Decoder health:** every frame must decode to its last byte.
- **Tick continuity and food bookkeeping.**
- **Motion-model check:** other players' positions between syncs are dead-reckoned and must land on the next sync.
- **Our own measured speeds.**
- **Fitted maximum turn rate vs size and boost.**
- **Other players' behaviour:** turn rates, heading change over 0.7 s, turning toward or away from us and toward food, boosting.
- **Predictor accuracy:** position error of straight, constant-turn and damped-turn predictions at 0.35, 0.7 and 1.0 s, by context (near us, boosting, near the border).

The decoders in `scripts/lib/legacy-wire.js` are shared by the harness and the analysis.

## Project layout

```
viper-royale-bot.user.js   # install this in Tampermonkey
scripts/build-iife.js
scripts/live-demo.js       # live demo harness (npm run live), writes captures
scripts/tracks.js          # capture analysis (npm run tracks)
scripts/latency-sim.js     # closed-loop planner simulation (npm run sim)
scripts/lib/legacy-wire.js # legacy v1 frame decoders ('T', 'F', 'K', 'M', input)
scripts/lib/capture.js     # capture writer/reader
scripts/lib/tracks.js      # sessions → player tracks → context, predictors, statistics
test/                      # offline checks (npm test)
dist/bot-iife.js           # generated
docs/PROTOCOL.md           # wire format notes (V7 + live legacy v1 server)
reference/                 # dumped client bundles (RE only)
```

## Behavior summary

Each tick (20 Hz) the planner simulates ~35 headings (plus boosted variants when a race or an escape calls for it) over the latency window plus `horizonSec`, with the server's speeds (u/s from the welcome cfg) and the measured turn limits.

- **Turn limits (v4.1).** The welcome cfg's `turn_rate` (6.09 rad/s) is not what the server applies. Measured live, the limit falls with size and is 15% lower while boosting: about 5.61 / 4.76 rad/s (cruising / boosting) at food 10 and 4.87 / 4.14 at food 415 ([docs/PROTOCOL.md](docs/PROTOCOL.md), `TURN_LAW`).
  - Our head is simulated with the limit for each step's boost state.
  - Enemies get their cruise limit, because they can drop boost to turn.
  - Past the measured sizes (food above ~770), our snake follows the falling line and enemies keep the largest measured size's limit, so both errors lean toward caution.

- **Spawn escape (v4.2; off since v4.2.2).** With `escapeStartGap` set to 300 (default 0, off), a life that spawns within that distance of the border heads for the centre until it is `escapeDoneGap` (550 u) inside, or for at most `escapeMaxSec` (15 s). Meanwhile food, remains and cut-offs are not goals; pellets on the way are still taken. Progress toward the centre weighs `escapeProgressW` (2) instead of 1, so neighbours' interception zones no longer turn the head along the wall so easily. Contact checks are unchanged. Live, most spawns are 180–232 u inside the border, and small snakes there gained about 25 food/min, against about 78 further in. In the ring-spawn sim (96 seeds), 77% of lives got 450 u inside within 15 s, against 52% without the escape, but deaths rose from 0.67 to 0.82 per minute (±~0.1). The sim's food is spread evenly, so it shows the cost of moving in among more snakes but not the richer interior. Weights 4 and 8 cost more deaths still (32 seeds).
  - Live A/B, 2026-12-18: 6 runs each way, alternating (ABBA), escape at 300 against 0, otherwise identical builds.
    - Ring-spawn lives (21 with the escape, 13 without) did leave the wall faster: a median 522 u inside at 10 s against 204 u. But the snake drifted back, and the share of the first minute spent within 350 u of the border was the same (54% against 57%).
    - Ring lives died within 20 s in 7 of 21 against 2 of 13. They gained a median 54 food by 60 s against 297.
    - Per run, adjusted for RTT: deaths/min +0.13 ± 0.21, kills/min −0.52 ± 0.34, food gained/min −31 ± 41.
    - None of these is significant on its own, but none favours the escape. So it is off.
    - Of the four lives in the escape runs that ended within 4.2 s of spawn, three died on the inward path, during the escape or as it ended. The fourth had spawned 472 u inside, too far in to escape.

- **Spawn hold (v4.2.1).** Until the bot's first command in a life, the client's own input frames used to go out unmodified. The client aims at its pointer, not along the new snake, and its first frame usually leaves before the bot's first tick (before `initial_state` in 47 of 64 captured lives). In one live life that frame turned a fresh snake 174°; with no traffic for the next 3.5 s, the server ran it 192 u into the border. Now each welcome starts a hold: client frames carry the new snake's own heading until the bot's first command, a death, or a closed stake gate. The heading is the direction to the centre for a fresh spawn, then `initial_state`'s `angle`, which also covers resumed reconnects. The welcome also drops the previous life's command. `__vrBot.status()` counts `heldFrames` and `passedFrames` (client frames that reached a live snake unmodified).
  - Live, 6 runs (34 lives): 17 frames held, 0 passed. The first frame after the welcome was on the spawn heading in 28 of 34 lives, against 15 of 64 before.
  - The server heading was more than 45° off the spawn heading within 1 s of the welcome in 6 of 34 lives, against 25 of 64 before. Both counts include the bot's own early dodges.

- **Safety is a hard constraint.** A move whose head would touch an enemy body (polyline capsules, not just vertices), an enemy head's projected path, or the projected border is penalised above any reward; if every move touches, the longest-surviving one is taken, boosting if that helps. Proximity to bodies and to the wall costs risk.
- **Escaping from inside a margin.** If the head already starts inside an enemy's clearance pad or the hard border margin, only true contact counts as a hit until the path leaves that margin, and depth costs risk. Without this every candidate is the same instant hit and the escape is picked blind; that was the last 0.2–0.9 s of 5 of 7 deaths in one live run.
- **Interception risk.** Live players turn ~100° in half a second to cut in front, so a straight-line head is not enough: every point of a candidate path that an enemy head could reach first (turn at its size's cruise limit, then run at its current speed) costs risk in proportion to that lead (`interceptW`, `interceptSec`). This is the cut-off test run in reverse.
- **Commitment.** The current command is kept unless another move scores `switchMargin` better, and goals are sticky; alternating between two near-equal escapes cancels out on the server.
- **Latency-aware.** Measured live, our observed heading follows the command sent RTT + ~0.1 s earlier (bot view 600–700 ms, wire 600–800 ms, at RTT 511–621 ms from `wsManager.getPing()`). For that window the simulation replays the commands actually sent, not just the latest one; replaying only the latest one fed a tick-by-tick command flip-flop. Remote snakes are advanced ~RTT/2 + interpolation along their heading.
- **Network stalls.** Receive gaps of 400–1000 ms are routine on the demo server. A snake whose position has not changed for longer than a server tick is dead-reckoned (enemies along their heading); for our own snake the replay window grows by the stall, because the server kept executing what we sent.
- **Prey vs threat.** An enemy whose head line runs at us is never taken as a cut-off target; in one live run both killers were the bot's own cut target coming head-on.
- **Earning.** Food is clustered and scored by value / ETA; remains (value-3 pellets) dominate. A cluster an enemy reaches first is discounted unless boosting wins the race (`boostMinValue`, duty-capped by `boostDuty`). Pellets swept along the path count too.
- **Kills (cut-off).** For enemies in range, the bot looks for a point Q on the enemy's path where our head passes with enough lead and our body still covers Q when the enemy's head arrives. Longer bodies open wider windows, so cuts get more frequent as the snake grows. Weighted by `aggression` and the victim's food.
- **#1.** Rank comes from the server's lobby-wide `leaderboard`. While #1: larger clearance (`leaderPadExtra`), aggression × `leaderAggressionMul` (0.3), higher risk weight; collecting continues. A long body still kills snakes that run into it.
- **Border**: square arena tracked live from `border_state` (including pending shrinks) and projected per simulation step. `borderSoft` / `borderHard` are distances in world units.
- **Golden ball** (`golden_ball_*` messages) is a goal when loose. Its food-equivalent value is unknown (`goldenBallValue`).
- **Auto-tune** after each death: more border margin after boundary deaths; more clearance, more interception weight and less aggression when lives are short; more aggression when lives are long but peaks small.
- **Black box.** The last ~3 s before each death (our head and command, nearest enemies' heads and body distances) is kept in memory: `__vrBot.deathTraces()`; `npm run live` writes it to `live-out/death-traces.json`.
- **Requeue** after death only into a **free** replay ("Play Again · Free", or a bare "Play Again" in a `demo=true` session). A "Play Again · {fee}" button is never clicked.
- **Session metrics** per browser profile (`localStorage.__vrBotSession`): one entry per death, with life length and kills.

### Known weaknesses (live demo, 2026-12-18)

- **Ring spawns.** 27 of 47 captured lives started 180–232 u inside the border: inside `borderSoft`, among other fresh snakes. From there v4.0.0 and v4.1.0 alike often took 30 s to over 2 min to gain their first 9 food. Neighbours inward of us make the way to the middle look risky (interception), so the head runs along the wall, and food and remains near the wall keep pulling it back. Heading for the centre first (the v4.2 spawn escape) did not help; see above.
- **Fresh snakes are prey.** In the v4.2.1 runs, 6 of 34 lives ended within 4.2 s of spawn, with or without the escape. In five of them a bigger snake (45–180 food), boosting most of the time, closed on our 10-food snake from 400–780 u, from ahead or across our path. The dodge then lost to the blind window, or flipped direction halfway. In the sixth, the bot's view froze 2 s before the death (receive stall).
- **Kills inside the reaction window.** Nearly every player kill was an enemy head, usually boosting, closing from 150–250 u in under 0.5 s, which is shorter than our blind window (RTT + 0.1 s ≈ 0.55–0.7 s). Across 11 runs, deaths per minute rose by about 0.5 per extra 100 ms of RTT.

### Data sources on the live 1win demo server

The demo server speaks the client's **legacy v1** protocol (JSON `welcome` / `initial_state` / `border_state`, binary `'T'` / `'F'` / `'K'` / `'M'` frames), not the V7 binary opcodes. The bot's own binary parser covers V7 only, so on this server entity and food state come from the client bridge (`window.wsManager` callbacks, re-hooked every 500 ms, and `window.gameSnakes`, which is authoritative for which snakes exist) plus the JSON messages. See [docs/PROTOCOL.md](docs/PROTOCOL.md).

## License

Private tooling; game assets in `reference/` belong to their respective owners.
