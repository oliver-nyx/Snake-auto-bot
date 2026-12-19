# Viper Royale Bot

Tampermonkey userscript that auto-plays the [Viper Royale](https://play.01tech.viperroyale.com/) **demo** (1win casino → *Demo mode*). It reads game state from the WebSocket stream and the client's own `wsManager`/`gameSnakes` bridge, and steers by rewriting the client's own binary input frames (`0x49`).

**Deliverable:** [`viper-royale-bot.user.js`](viper-royale-bot.user.js) (v4.3.1)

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
- `exact: true` and `tracks` > 0 — heads are placed from the server's `'T'` frames (see *Exact heads*)
- `collect`: `{ phase, leftSec, wins, attempts, cancels, expires, failures, lost, lastReason, minFood }`; `phase` is `none` / `pending` / `countdown` / `window` / `success`

HUD (bottom-left): mode, boost, food/peak, leaderboard rank, kills, goal, safety, RTT, planner cost, collect phase and wins — toggle with `__vrBot.toggleHud()`.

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
| `__vrBot.sessionStats()` | Rounds, avg/best peak food, avg life, kills, death % breakdown, wins (`wins`, `pctWin`, `collected`, `collect`) |
| `__vrBot.clearSession()` | Reset session counters |
| `__vrBot.pure` | Pure helpers: planner (`planMove`, `chooseGoal`, `planCut`, `scoreTrajectory`, `simulateHead`, …), border projection, `stakeGate`, leaderboard rank |
| `__vrBot.plannerParams(me, rttMs, leader, half)` | Planner parameters as the live tick builds them |

Death log key: `localStorage.__vrBotDeathLog`  
Tuned cfg snapshot: `localStorage.__vrBotCfgSnapshot` (restored on reload when `autoTuneEnabled` is true)

## Build and test

```bash
npm install        # dev dependency: playwright-core (drives your installed Chrome)
npm run build      # dist/bot-iife.js — naked IIFE for injection
npm test           # offline: build + input-hijack + v3.4/gate checks + planner scenarios + wire decoders + tracks + v4.3 (exact heads, collect, input pacing) + walls (recovery room, turn reversal, corner replays, real contact past the margin) + scale (arena size, snake count)
npm run live       # live 1win demo session (default 240 s): see below
npm run login      # log in to your 1win account in a visible window, for LOGIN=1 runs: see below
npm run sim        # offline closed-loop planner check under the measured ~0.7 s input lag
npm run tracks     # offline analysis of all live captures (players' movement, motion model, predictors)
```

`npm run sim` replays the planner against a 20 Hz truth model: moving enemies with trailing bodies, food, a square border, and the live-measured physics (radius from food, turn limit by size and boost). The bot sees 0.4 s old snapshots and its commands land 0.3 s later. It compares the old latency model with the current one over the same seeds: `node scripts/latency-sim.js [seeds] [seconds]`. Environment options:

- `UP` / `VIEW` / `RTT` / `VARIANTS`: latency settings and which variants to run.
- `BOT`: another build to load (old vs new build A/B).
- `ME_FOOD`: our snake's food at spawn.
- `PHYS=cfg`: the old 6.09 rad/s world.
- `SPAWN=ring`: every life starts like a live ring spawn, 180 u inside a random wall and facing the centre, with `FRESH` (default 4) new snakes beside it. It also prints per-life escape time, food in the first 30 s, deaths under 20 s, and distance from the wall at 5 s and 10 s. The spawn escape is off by default; `ESC_START=300` turns it on, and variant `noEscape` forces it off. `ESC_W` overrides `escapeProgressW`; `ATTACK` sets how often enemies swerve at us (per tick, default 0.01).
- `COLLECT=1` (builds from 4.3): a life that reaches `cashout_min_food` + `collectMarginFood` (515) starts a collect. It must survive `COUNTDOWN` s (30), then reach the wall within `WINDOW` s (15). The output adds the collects won, deaths by phase and by collect age, and the time from the window opening to the exit. With `ME_FOOD=500` a collect starts mid-life, as live; at 515 or more it starts at spawn, and spawn deaths dominate. `DEBUG_COLLECT=1` prints each expired window to stderr, with the wall distance when it opened, the closest approach and the distance at expiry.
- `CFG='{"stallW":0}'`: overrides of the build's config, for A/B runs of single settings.
- `SEED0`: runs seeds `SEED0+1 … SEED0+seeds`, to split one sample across processes.
- `LEADER=1`: plans with the #1 settings (`leaderPadExtra`, `leaderAggressionMul`, risk × 1.4). Live, a big snake is #1 most of the time.
- `ME_LEN`: our body length at spawn (default 150; live, about 4,640 u at 3,561 food).
- `ENEMIES` (default 14) and `KILLS=1`: with kills on, an enemy whose head touches our body dies, leaves value-3 pellets along its body and respawns elsewhere. Without it, enemies cross our body unharmed, which no live giant sees (one live life made about 1,868 kills).
- `REMAINS=s`: every `s` seconds, a dead snake's remains (value-3 pellets every 15 u along 300 u) appear running in from a wall, half of them at a corner. Live, remains often lie by the wall where their snake hit it.
- `HALF`: the arena's half size (default 1300; live 1224.9–1365.4). `FOODS`: pellets kept in the arena (default 220 × (HALF / 1300)², the default density).
- The summary line counts deaths at the wall separately: `deaths/min 0.22 (wall 4 of 94)`. A wall death is the head centre crossing the border, as live (docs/PROTOCOL.md); `WALL_EDGE=1` counts the head's edge instead, the rule before 4.3.3's runs.

`npm run live` opens the 1win page in headless Chrome, clicks **Demo mode**, injects `dist/bot-iife.js` into the game frame at document-start, and measures from the network layer. Set **`LIVE_VISIBLE=1`** for a normal visible Chrome window (keep it in the foreground while recording).

- input frames per connection (sequence duplicates / reordering),
- whether each on-wire input frame carries the bot's direction,
- the server-reported heading of our snake (decoded from legacy `'T'` frames) vs the bot's and the client's input at lags 0–1500 ms,
- border tracking, ghost entities, hook health, death → requeue cycles,
- play outcome (`play`): life lengths, peak food, lobby rank (from `leaderboard`), kills and our deaths decoded from the wire's `'K'` frames, boost share, planner cost,
- network stalls (`play.stalls`): per-connection receive and send gaps over 250 ms, and the largest staleness of our own position the bot saw,
- input rate (`wire.inputRate`): input frames per second and the median and p95 gap per connection,
- collect (`collect`): the server's `cashout_rule`, every `cashout*` message of ours both ways with its time, other snakes' collect messages by type, alive samples by collect phase, and the bot's final collect state.

Output: `live-out/live-report.json`, `live-out/live-samples.json`, screenshots. Pass a duration in ms: `node scripts/live-demo.js 120000`.

Long runs:
- **`BOT_CFG='{"collectEnabled":false}'`** overrides the bot's config in the page and re-applies it every second, because a reloaded game frame starts from the build's defaults.
- **`PROGRESS_S`** (default 60) prints a progress line at that interval: the life's age, food and peak, body length, rank, kills, deaths, lives and the longest life so far.
- **`SHOT_S`** (default 60) sets the screenshot interval.
- **`STUCK_S`** (default 45): with no live snake for that long, the harness prints the page's and the game frame's text, saves a screenshot (`live-stuck-<n>.png`), keeps the game frame's death traces, and enters the demo again. A new life normally follows a death within about 2 s. A demo session ends 43–62 min after entering demo mode; after that the game shows **Your demo session has ended** with **Back to Casino** and starts no new life, while a life already running goes on (docs/PROTOCOL.md). Entering demo mode again starts a new session. `report.recoveries` lists each attempt, with the page's and the game frame's text.
- **`live-out/STOP`**: creating this file ends the run early with the full report.
- **`report.lifeTable`** lists, per life (our snake id; a resumed reconnect keeps it):
  - start time and minutes alive
  - peak food and peak body length
  - the spawn length (`spawnLen`: the median while food ≤ 12, from 3 s into the life; the client's path length is noisy at both ends of a life) and peak ÷ spawn (`lenGrowth`)
  - food growth against the spawn's 10 food (`foodGrowth`, server-authoritative)
  - whether the life was still running at the end

`__vrBot.status()` gives `myLen` (body length along the client's path), `lifeSec`, `peakFood` and `trap` (how many units the chosen path's end lacks for a half circle clear of the wall; 0 when it has room).

`HOST_RULES='MAP 1win.com <ip>'` passes `--host-resolver-rules` to Chrome, for a local resolver that returns no address for the 1win host. Look the address up with a public resolver first (`nslookup 1win.com 8.8.8.8`); it applies to the harness's browser only.

**Logged in (`LOGIN=1`).** By default the harness plays the demo logged out. To play it logged in to your 1win account:

1. `npm run login` opens a visible Chrome window on the game page with the Login dialog's Email tab.
   - Copy `.env.example` to `.env` (gitignored) with `VR_LOGIN_EMAIL`, `VR_LOGIN_PASSWORD`, and captcha solver keys; `npm run login` and `npm run live` load it automatically.
   - With credentials in `.env`, Playwright fills the form; otherwise type them into the window yourself.
   - 1win then shows a GeeTest slider puzzle ("Slide to complete the puzzle"). Solve it in the window, or configure solver keys in `.env` so `npm run login` solves it automatically (`CAPTCHA_PROVIDER_ORDER`, default `2captcha,capsolver,capmonster,nextcaptcha`).
   - It waits `LOGIN_WAIT_S` (default 600) s, then saves the session to `live-out/auth-state.json`.
2. `LOGIN=1 npm run live` (with `HOST_RULES` if needed) loads that session headless and checks that the page is logged in. If the session has expired, it stops and asks for `npm run login` again. At the end of a run it saves the refreshed session.

What stays the same and what to keep in mind:
- **Demo only.** The game frame must still be a demo session (`?demo=true` in its URL). Any other frame is left at once and ends the run, before the bot acts in it. The bot's own stake gate (demo session, zero entry fee, `0usd` arena host) applies as always.
- **Credentials.** They are read from the environment only, removed from it before Chrome starts, and never printed, saved or put in the report. One submit per run of `npm run login`, with no retries, since repeated failed logins can lock an account.
- **The session file.** `live-out/auth-state.json` holds the account's session cookies: it is git-ignored, but anyone with the file has the session while it lasts. Delete it to log the harness out.
- `report.login.loggedIn` records the check.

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

`node scripts/deaths.js [capture …]` prints, for every death of our snake in the captures, the server's view of its last seconds, independent of the bot's own view:
- **Per row:** time to death; our position, heading, boost and food; the gap to the wall; the command and boost that had reached the server by then; how late that tick's frame arrived; and the gap since the previous input frame.
- **Nearest 3 snakes:** head distance, body distance, heading, boost and food.
- **Options:** `SEC` (seconds before the death, default 4), `STEP` (ticks per row, default 2), `JSON=<file>` (all rows as JSON).
- **Input timing:** inputs are placed on the server's clock: C = min(receive time − server time), and an input sent at t has reached the server by server time S when t ≤ S + C − 25 ms.

## Project layout

```
viper-royale-bot.user.js   # install this in Tampermonkey
scripts/build-iife.js
scripts/live-demo.js       # live demo harness (npm run live), writes captures
scripts/tracks.js          # capture analysis (npm run tracks)
scripts/deaths.js          # death forensics from captures
scripts/latency-sim.js     # closed-loop planner simulation (npm run sim)
scripts/login.js           # 1win login in a visible window (npm run login), session for LOGIN=1
scripts/lib/account.js     # 1win login form helpers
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
  - **Past r 21.6 (v4.3.1).** Our own snake follows a table measured on one life grown to food 14,108 (r 53.6). The rate falls faster than the line and is flat at 1.348 / 1.145 rad/s (cruising / boosting) from r ≈ 37.6. Before, the line with a 1.5 rad/s floor overestimated a big snake's turn by up to 59% (at r 37.6), so its planned escapes were sharper than the server allowed.
  - Enemies keep the largest size the line covers (r 21.6), which overestimates a big enemy's turn, the cautious side.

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

- **Exact heads (v4.3).** The server's `'T'` frame carries every visible snake's heading and boost each tick, and the server moves a head by a fixed rule: turn first, then advance `speed / tick_rate` at that tick's speed. The bot parses the frames (`parseLegacyTails`, same result as `scripts/lib/legacy-wire.js` on all 7,001 captured frames) and integrates each snake from its last `SPAWN`/`SYNC` position (`applyTailsFrame`). On the captures, intervals with regular frames land on the next `SYNC` within 0.0035 u (median; p99 0.0096 u, n 15,191).
  - **Exceptions.** In the latest capture, 36 such intervals missed by exactly one step (6.93 or 13.59 u), cause unknown. Intervals that cross a tick the server never sent (its heading is not on the wire) missed by up to 7.6 u.
  - **Worst case.** Every miss but one is within one boost step (the exception: 14.07 u, a boosting snake turning hard, cause unknown), and each is corrected at the next `SYNC`, about 0.5 s later. Before clearing a snake, the server can send it a `SYNC` with every field zero; the tracker drops the track rather than move the head to (0, 0). The client's drawn heads, which the planner used before, were 37 u off at the median and 60 u at p90 for enemies within 300 u. The planner uses an exact head with no render lag; a track more than 5 ticks without a frame falls back to the client's entry.
- **Input pacing (v4.3).** The client sends one input frame per rendered frame. In the headless harness that was 3.4–3.9 per second, so the bot's command often waited 250–300 ms for the next frame. When no input frame has gone out for `inputIntervalMs` (45 ms), the bot sends one through the client's own sender: same socket, the client's own `inputSeq`, no second stream. In the simulator, cutting the command delay from 0.16 s to 0.06 s took deaths from 0.65 to 0.33 per minute (24 seeds).
- **Boost clearance (v4.3).** Live, 4 of 7 deaths came within 0.8 s of a boost that started 190–340 u from the eventual killer. Boosts for races and cuts now need every enemy head to be more than `boostClearance` (300 u) away. Escape boosts are exempt. In the simulator, at a command delay of 0.06 s and 96 seeds, deaths were 0.41 per minute with the clearance and 0.59 without it.
- **Stall margin (v4.3).** Live, a page stall of 2.2 s sent no input while the snake ran on its last command into the wall. A command whose straight continuation for `stallSec` (1.5 s) past the planning horizon would end inside the hard border margin is penalized (`stallW`). The simulator has no stalls, so it cannot show the benefit. It does show the cost: 0.41 against 0.46 deaths per minute without the margin, a difference inside the noise.
- **Walls for big snakes (v4.3.2).** In the 4.3.1 survival run, a 3,561-food snake (r 33.9, turning radius ~66 u) died at the wall with no enemy near: it ran straight at remains in the top-left corner, every candidate path still clear for the 1.6 s horizon, until one second later every path hit. The way out of a corner needs about 1.7 turning radii of room on one wall, past the end of the horizon.
  - **Recovery room (`wallRecovery`).** A path whose horizon is clear must also end where a half circle at the cruise limit (either way) keeps the head `borderHard` off the wall (`recoveryGap`, border projected to the end of the half circle). Each unit missing costs 1/`trapFullU` of a hit, up to a full hit, and a trapped path gets no credit for the food along it: in corner replays a dense remains trail was worth more than a 2 u trap, which then deepened until every path hit. `__vrBot.status().trap` shows the chosen path's shortfall.
  - **Turn reversal (`turnReverseW`, 3).** While a turn is under way (the current command more than 0.3 rad to one side of the heading it will meet), a command as far to the other side costs 3. Without it, left and right U-turns alternated near a corner as the food along each changed, and the head ran on into the corner.
  - **Corner replays** (closed loop, no enemies, the bot's own turn table, a remains trail out of a random corner, 3,561 or 14,000 food, delay 0.1–0.35 s, 120 seeded cases): 4.3.1 died at the wall in 22, 4.3.2 in 1, which started 395 u from the corner aimed into it at 14,000 food and needed more room than it had.
  - **Simulator** (`ME_FOOD=3500 ME_LEN=4600 LEADER=1 KILLS=1`, survival profile, RTT 0.15 s, 84 seeds × 300 s per arm):

    | Arm | Wall scenario (4 enemies, remains every 5 s) | Full scenario (14 enemies, remains every 10 s) |
    |---|---|---|
    | 4.3.1 | 0.295 deaths/min, 49 at the wall | 1.021 deaths/min, 26 at the wall |
    | 4.3.2 | 0.195 deaths/min, 0 at the wall | 0.988 deaths/min, 0 at the wall |
    | 4.3.2, no recovery check | 0.352, 53 at the wall | — |
    | 4.3.2, `turnReverseW` 0 / 1 | 0.233 / 0.207, 3 / 3 at the wall | 0.945, 0 at the wall |

    In the full scenario, deaths on enemy bodies dominate and the total did not change; the simulator's enemies swerve at us far more often than live ones (about 1 death/min against one per 35–46 min live). Food per minute is about 7% lower with `turnReverseW` 3.
  - **Small snakes:** at the reference settings (`RTT=0.05 VIEW=0.05 UP=0.06 ME_FOOD=520`, 96 seeds × 120 s), 0.505 deaths/min for 4.3.1 against 0.474.
  - **Tried and dropped:** a limit of 135° on how far a command may turn from the heading it meets (no difference, even with the planner's delay estimate 150 ms off), and skipping food in corner pockets narrower than the turning circle (1 wall death without it against 4 with it).
- **Real contact past the margin (v4.3.3, `wallDeathTier`, `wallKillGap`).**
  - **The death.** In the 4.3.2 survival run, a 4,541-food snake died in the bottom-left corner after 60.5 min. A 42-food snake had run 150–220 u to its north, alongside it, which shut the only turn away from the south wall.
  - **Why the bot chose it.** 2.2 s before the end, every path hit within the 1.56 s horizon. The turns north ran into the small snake's predicted straight path at 1.44 s. The diagonal into the corner only crossed the hard margin, at 1.50 s, so it scored best. Its head centre reached the wall 2.35 s later.
  - **The wall rule.** The server ends a snake when its head centre crosses the border (docs/PROTOCOL.md), so a 4,500-food snake that crosses `borderHard` still has about 85 u.
  - **The change.** A path that crosses the margin is now followed on to real contact: the centre within `wallKillGap` (8 u) of the border, or a body or head hit. Contact costs a second hit penalty. So does a path that ends where neither half circle keeps the centre off the wall.
  - **Replay of the death** (the bot's own trace, closed loop, other snakes replayed from it; starts 3.0–2.1 s out × command delays 0.2, 0.257 and 0.32 s): 4.3.2 died in 10 of 15, 4.3.3 in none. From 2.0 s out both die, and so does every fixed heading tried.
  - **Simulator** (centre rule, 84 seeds × 300 s per arm; deaths, 4.3.2 against 4.3.3): wall scenario 82 against 81, full scenario 415 against 426, small snakes 458 against 458, reference settings 184 against 188. None of these differences is outside the noise, and food per minute is unchanged. The change only acts when every path crosses the margin, which the simulator's enemies rarely bring about.
- **Boost-aware interception (v4.3.4, `interceptBoost`, on).**
  - **The deaths.** In survival run 4 (4.3.3), all four snakes that killed us were boosting at the hit. jhon2003 started 0.6 s before it and Diego R 1.0 s before it (`scripts/deaths.js`, cap-20261218-192827). The interception risk had let each head reach our path only at its current speed, so a cruising head 250 u to the side counted as harmless.
  - **The change.** Boosting costs no food live (see *Collect*), so any snake can start at once. The interception risk now lets every head run at boost speed after its turn. Straight-line contact still uses its current speed. Test I3: a cruising head 260 u to the side adds 1.44 of risk to our straight path, against 0.01 with the setting off.
  - **Simulator** (84 seeds × 300 s per arm; deaths, off against on):

    | Scenario | Deaths off → on | Food/min off → on |
    |---|---|---|
    | Giant (3,500 food), 14 enemies, kills and remains | 426 → 299 | 1,252 → 1,160 |
    | Giant near the walls, 4 enemies | 81 → 69 | 592.7 → 588.1 |
    | Small snake, default settings | 458 → 293 | 37.4 → 29.9 |
    | Reference settings (`RTT=0.05 VIEW=0.05 UP=0.06 ME_FOOD=520`) | 188 → 124 | 50.8 → 45.7 |

    The cost is food: 1–20% less per minute, since boostable heads now get more room. Wall deaths stayed at 0 in the wall scenario. Planner time in test K1 rose from 5.1 to 5.4 ms.
- **Arena size and snake count (v4.4).**
  - **Arena size.** The border always comes from the server's `border_state`, followed as it grows or shrinks, so the arena can be any size. The arena is a square (wall distance = max(|x|, |y|), as in the client's border code); another shape would need new code. What used to assume the live 1225–1365 u arena now scales with it:
    - **Collect stage.** The countdown's last stage starts `collectStageLeadSec` (10 s) before the window, or earlier when the wall is farther: early enough to cruise to within `collectReachSec` of it first, with a quarter spare (`collectStageLead`). Live walls are at most 1,365 u away, so there it is always 10 s.
    - **Collect boost.** When cruise cannot reach the stage point by the window, or the wall within the window's time left, with a fifth spare, the stage or exit goal boosts (`collectNeedsBoost`; boosting costs no food). `boostClearance` and `boostDuty` still apply.
    - **Small arenas.** `borderSoft` is at most 0.4 × half, the collect's calm points are at most half − `borderSoft` away, and the spawn escape ends at 0.6 × half if `escapeDoneGap` would not fit. Arenas with a half of 550 u or more are unchanged.
  - **Snake count.** No cap: every snake the server sends is an obstacle.
    - **Reach cut (exact).** A path within the horizon stays within `pathReach` of the head (the fastest of its speeds × horizon), so paths are scored only against snakes whose box (body, head run and pad) lies within that reach, or whose head could reach such a path by boosting (`obstaclesInReach`). Rival arrival times skip snakes whose straight-line time alone is no better (`rivalEta`), and the trace recorder keeps its 4 nearest without sorting all snakes. None of this changes a score: test S1 compares 1,440 paths in 60 random scenes, and the simulator gives the same deaths and food per minute as 4.3.4 on the same seeds (giant scenario 299 and 299, reference 124 and 124).
    - **Goal cap.** Goal choice (food races, body zones, cut-offs, calm points) weighs at most `goalObstacleMax` (256) snakes, the nearest heads. Path safety always weighs every snake in reach.
    - **Planner time per tick** (`planMove`, one core of this machine, same scenes and decisions):

      | Snakes × vertices, square | 4.3.4 | 4.4 |
      |---|---|---|
      | 24 × 40, 2,350 u | 2.3 ms | 1.6 ms |
      | 800 × 40, 2,350 u | 25.9 ms | 7.4 ms |
      | 3,200 × 150, 3,000 u | 119.7 ms | 34.4 ms |
      | 6,400 × 150, 3,000 u | — | 60.8 ms |

      A tick is 50 ms. What is left grows with the snakes' vertex count, since every snake is read once per tick. These views are far denser than live ones: the server sends only the snakes in view.
- **Collect (v4.3, demo only).** The game's win is a collect. Press COLLECT, survive 30 s, then cross the edge during the 15-second exit window. The server's `cashout_rule` sets the minimum food (500 live).
  - **Request.** At minimum + `collectMarginFood` (515), the bot sends the client's own `wsManager.sendCashout()` (`{"type":"cashout"}`). This happens only while the stake gate is open and `economics_info.entry_fee` is exactly 0.
  - **Phases.** The server's replies (`cashout_response`, `cashout_window_open`, `cashout_cancelled`, `cashout_expired`, `cashout_success` for our id) drive the phase: `pending`, `countdown`, `window`, then `success`. A refusal or cancel returns to `none` and retries after 3 s.
  - **Countdown.** No cut-offs (`aggression` 0), `collectPadExtra` more clearance, risk weight × `collectRiskMul`, and no goal boosts.
    - **Calm goal (`collectCalm`, on).** Food is not a goal, since collecting needs no more of it; pellets on the path still count. The goal is a point 500 u away, chosen from 12 fixed directions and at least `borderSoft` inside the wall. The choice weighs how much later than us the nearest enemy head could reach that point (capped at 4 s) and the clearance from enemy bodies.
    - **Calm evidence.** In the simulator, 96 seeds each with the collect starting mid-life, countdown deaths fell from 30 to 13, and collects won rose from 168 of 203 to 174 of 196.
    - **Arms that did not clearly help.** A goal boost toward the wall in the window (`collectExitBoost`, off) cut the median exit from about 4.1 s to 2.5 s but won no more collects. Dropping the extra clearance and risk weight (`collectRiskMul` 1, `collectPadExtra` 0) gave 180 wins against 15 deaths, against 174 and 18; that is inside the noise.
  - **Window.** The goal is a point 120 u beyond the nearest wall, and reaching the wall scores as an exit, not a hit.
  - **Win.** A success ends the round as `WIN` in the death log and session stats (`wins`, `pctWin`, `collected`), and requeues through the free Play Again like a death.
  - **Boosting does not drain food.** Captured boost runs, 4.5 s of them at food 500+, cost 0 food, so an escape boost in the countdown cannot drop the snake below the minimum.
  - **No waiting at the wall.** The live wall is at most 1365 u from the centre, 9.9 s of cruise, so it is always reachable within the window. The last 10 s of the countdown move toward the wall only when it is more than `collectReachSec` (8 s) of cruise away.
  - **Simulator evidence for not waiting** (48 seeds each, collect starting mid-life, before the calm goal):
    - waiting near the wall for the whole countdown won 69.6% of collects
    - waiting for the last 10 s won 81.0%
    - not waiting at all won 83.5%
    - exits took a median 2.9 s of the 15 s window
  - **Expired windows.** An expired window does not end the life: the bot stays alive with its food and requests again after 3 s. With calm on, 4 of 196 windows expired. In each, the wall was 837–1098 u away when the window opened, and enemies turning back along the wall held the head 250–570 u short of it.
  - **Live, 2026-12-18 (one 420 s run, `live-out/live-report.json` → `collect`).** 3 lives, 2 collects requested, 2 won, 0 deaths.
    - In both, the server confirmed within 0.1 s and opened the window 30 s later. The head crossed the wall 4.2 s and 5.2 s into the window.
    - Each win requeued through the free Play Again.
    - Input went out at 13–16 frames/s (median gap 58–64 ms), against 3.4–3.9 before pacing.
    - All 6,284 joined input frames carried the bot's direction.
    - This is two collects, not a win rate.
  - **What 100% would take.** Nothing guarantees a win. In the simulator, with calm on, 18 of 192 collects that ended in a win or a death ended in a death: 13 in the countdown and 5 in the window. Live opponents hunt harder than the simulator's (see *Known weaknesses*).
- **Survival profile for a long-lived, growing snake.**
  - **Settings:** collect off (`collectEnabled: false`, because a collect ends the life), no cut-offs (`aggression: 0`), no goal boosts (`boostClearance: 1e9`). Escape boosts stay.
  - **Applying it:** set it at runtime through `__vrBot.cfg`, or in the harness with `BOT_CFG`. It is not the default.
  - **Self-collision:** the server has none, so a long body is never a hazard to its own head (docs/PROTOCOL.md).
  - **Simulator, 1,000-food snake planning as #1:** deaths per minute were 0.52 with the default settings and 0.46 with this profile (72 fresh seeds of 300 s each; earlier 48-seed arms gave 0.56, 0.42 with no cuts and 0.44 with no goal boosts). Food per minute was 54.6 and 57.6.
  - **What the simulator leaves out:** it has no kills, so it shows only what cut-offs cost, not the remains they drop live.
  - **Arms that did not help:** more clearance (`safetyPad` 14: 0.58) and a stronger interception risk (`interceptW` 4: 0.53).
  - **Live, 2026-12-18 (headless harness, `scripts/deaths.js` on the captures):**
    - **4.3.0, 55 min:** the second life lived 45.8 min, peaked at 14,108 food (1,411× the spawn's 10) and about 17,700 u, was #1 with about 1,868 kills, and was killed head-on by a boosting 102-food snake that circled its head (see *Known weaknesses*). That giant turned at 1.35 rad/s, not the 2.1 the old turn model assumed; hence the v4.3.1 turn table.
    - **4.3.1, stopped at 39.2 min:** the second life lived 34.7 min, peaked at 3,583 food and 4,666 u, and died at the wall in a corner with no enemy near; hence the v4.3.2 wall handling.
    - **4.3.2, stopped at 110 min** (the harness could not get a new life after the third death; hence `STUCK_S`):

      | Life | Lived | Peak food (× spawn) | Peak length (× spawn length) | 500 food at | 5,000 u at | Death |
      |---|---|---|---|---|---|---|
      | 1 | 20.8 min | 4,393 (439×) | 5,745 u (56×) | 2.9 min | 17.9 min | boosting east, ran into the body of a 12-food snake that swung in front |
      | 2 | 22.2 min | 6,009 (601×) | 7,792 u (62×) | 1.0 min | 16.0 min | a 140-food snake circled and crossed in front; the bot reversed its turn twice in the last 0.7 s |
      | 3 | 60.5 min | 4,541 (454×) | 5,924 u (82×) | 8.7 min | 56.7 min | the corner death above (hence v4.3.3) |

      Peaks and spawn lengths (102, 125 and 72 u) are from `report.lifeTable`. Crossing times are from the once-a-minute progress lines. The spawn has 10 food, so 500 food is 50× by mass. All three lives were #1 when they died.
    - **4.3.3, stopped at 73.8 min** (`STUCK_S` re-entered demo mode at 62.7 min after the session ended):

      | Life | Lived | Peak food (× spawn) | Peak length (× spawn length) | 500 food at | 5,000 u at | Death |
      |---|---|---|---|---|---|---|
      | 1 | 0.2 min | 10 | — | — | — | page-load stall: the server's frames arrived 4.0–5.1 s late; ran into the wall |
      | 2 | 12.0 min | 1,019 (102×) | 1,353 u (12×) | 8.5 min | — | 70-food jhon2003, boosting from 0.6 s before the hit, crossed in front |
      | 3 | 2.8 min | 437 (44×) | 650 u (5.5×) | — | — | 151-food Diego R, near for 43 s, boosting from 1.0 s before the hit |
      | 4 | 18.6 min | 4,623 (462×) | 6,008 u (80×) | 1.6 min | 17.6 min | 39-food emi2005, boosting from 379 u out, cut across the head; 113 kills |
      | 5 | 27.9 min | 2,163 (216×) | 2,874 u | 7.9 min | — | 63-food kirill228, boosting from 593 u out, with two more boosting snakes near |
      | 6 | 10.8 min at the stop | 801 (80×) | 1,149 u (12×) | 8.0 min | — | still alive |

      Deaths are from `scripts/deaths.js` on cap-20261218-192827; "boosting from" is the first row in which the killer was among the three nearest heads, so it may have started earlier. Life 5's spawn length was not recorded. Every snake that killed us here was boosting at the hit, against heads the planner assumed would keep their speed; hence v4.3.4's `interceptBoost`.
    - In the 4.3.0, 4.3.1 and 4.3.3 runs the first life died within a minute of the page loading, while the harness's software-rendered Chrome was still stalling (frames 1.8–4.7 s late in one).
- **Safety is a hard constraint.** A move whose head would touch an enemy body (polyline capsules, not just vertices), an enemy head's projected path, or the projected border is penalised above any reward; if every move touches, the longest-surviving one is taken, boosting if that helps. Proximity to bodies and to the wall costs risk.
- **Escaping from inside a margin.** If the head already starts inside an enemy's clearance pad or the hard border margin, only true contact counts as a hit until the path leaves that margin, and depth costs risk. Without this every candidate is the same instant hit and the escape is picked blind; that was the last 0.2–0.9 s of 5 of 7 deaths in one live run.
- **Interception risk.** Live players turn ~100° in half a second to cut in front, so a straight-line head is not enough: every point of a candidate path that an enemy head could reach first (turn at its size's cruise limit, then run at boost speed, since boosting costs no food; at its current speed with `interceptBoost` off) costs risk in proportion to that lead (`interceptW`, `interceptSec`). This is the cut-off test run in reverse.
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
- **Hunters that keep turning (v4.2.2 forensics, `scripts/deaths.js`).** In one death at food 525, a boosting snake turned toward us by about 13° per tick for 0.9 s, from 169° to 263°. Our commands at the server were −45° (boost), then 124°, then −146°, then 22° (boost), each held for one client frame of 250–265 ms. Each escape went to the other side of a head that kept turning in. The planner models an enemy head as straight-line motion plus an interception zone, not as a pursuer that turns. Input pacing (v4.3) shortens each command's hold, but it does not change that model.
- **Giants against small boosting snakes.** The 45.8-min life above (14,108 food, head radius ~56 u, turn 1.35 rad/s, turning radius ~103 u) died when a 102-food snake, boosting, swung its heading from 356° to 129° within 0.6 s around our head and crossed in front of it. A snake that size cannot turn out of that; the planner's interception term assumes a straight run after one turn. All four killers in survival run 4 were boosting at the hit as well; since v4.3.4 the interception term assumes any head can boost (see above).
- **Page stalls.** In the headless harness, 2 of 7 deaths followed a stall in which no input left the page for 1.5 s or more. A throttled background tab in a normal browser stalls the same way, so keep the game tab visible.

### Data sources on the live 1win demo server

The demo server speaks the client's **legacy v1** protocol (JSON `welcome` / `initial_state` / `border_state`, binary `'T'` / `'F'` / `'K'` / `'M'` frames), not the V7 binary opcodes. The bot's own binary parser covers V7 only, so on this server entity and food state come from the client bridge (`window.wsManager` callbacks, re-hooked every 500 ms, and `window.gameSnakes`, which is authoritative for which snakes exist) plus the JSON messages. See [docs/PROTOCOL.md](docs/PROTOCOL.md).

## License

Private tooling; game assets in `reference/` belong to their respective owners.
