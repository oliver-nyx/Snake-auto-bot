# Viper Royale — client protocol (reversed)

Source build: `reference/main-yApYQoUP.js` (constants `Le`, tail ops `xn`).

## Binary message opcodes (`u8` first byte)

| Opcode | Name |
|--------|------|
| 1 | `TAILS_DIFF` |
| 2 | `FOODS_DIFF` |
| 16 | `WELCOME` |
| 17 | `PONG` |
| 18 | `INITIAL_STATE` |
| 19 | `KILL` |
| 20 | `LEADERBOARD` |

Tail entry kinds inside `TAILS_DIFF`: `SPAWN=1`, `UPDATE=2`, `CLEAR=3`, `SYNC=4`.

## Scales

| Field | Decode |
|-------|--------|
| Position | `i16 / 8` (little-endian) |
| Angle | `u16 / 65536 * 2π` |
| Radius | `u16 / 100` |
| Food xy in `FOODS_DIFF` | `i16 / 10` |

## Client input (binary)

- Opcode `0x49` (`'I'`)
- Varint sequence
- `int16 dx`, `int16 dy` (÷ 32767)
- `u8` boost flag

JSON fallback: `{ type: 'input', dx, dy, boost }`.

`dx`/`dy` are a **world-space unit vector** (client computes `(pointerWorld - head)` normalized; see `getInput`), not a screen delta.

**Input cadence:** the client emits one `0x49` frame **every render tick** while alive
(`getInput()` → `sendBinaryInput(p.dx, p.dy, p.boost)` in the frame loop), each with the
client's own incrementing `inputSeq`. A bot that opens a second input stream on the same
socket loses the per-tick sequence race. The bot therefore rewrites `dx/dy/boost` on the
client's outgoing frames in place (keeping the client's sequence) rather than sending its
own — see `__vrPatchOutgoing` in the userscript.

## JSON event types (also handled)

`welcome`, `initial_state`, `spawn`, `update`, `sync`, `clear`, `kill`, `foods` / `foods_diff`, `foods_snapshot`, `border_state`.

## Live 1win demo server — legacy v1 (observed 2026-12-17)

Socket: `wss://01tech-game-sa-0usd-03.tunlgrid.com/ws?token=…&input_bin=1` (`0usd` = zero-stake arena).
Client bundles are the same as `reference/` (entry `main-peBO4BDM.js`, `index-*` hashes match).

Traffic seen in one round (counts from a probe):

| Direction | Kind | Notes |
|-----------|------|-------|
| recv | JSON `welcome`, `initial_state`, `server_caps`, `economics_info`, `reconnect_info`, `cashout_rule`, `searching_spawn` | once per connection |
| recv | JSON `border_state` (~1/s), `world_stats`, `leaderboard`, `pong` | periodic |
| recv | binary **84** `'T'` legacy v4 tails (bulk of traffic), **70** `'F'` foods, **75** `'K'` kill, **77** `'M'` minimap | none of the V7 opcodes 1/2/16/18/19 |
| sent | JSON `hello`, `ready`, `ping`; binary **73** input | input layout unchanged |

**JSON welcome** (`"version":1`): config is **snake_case, nested under `cfg`**, e.g.
`{"type":"welcome","id":"…","name":"Guest…","x":…,"y":…,"version":1,"cfg":{"world_half_size":3000,"tick_rate":20,"segment_spacing":6,…}}`.
The client's `_handleJson` reads `world_half_size` from the top level, so its normalized `onWelcome` cfg reports
the 5000 default here. Read the raw message instead.

**Legacy `'T'` (op 84, ver 4)** — `_parseLegacyV4Tails`: `u8 84 | u8 4 | varint seq | varint serverTime | varint tick | varint count`,
then per entry `u8 kind | u8 idLen (1..32) | idLen ASCII id`:

| kind | Layout (positions are **f32 world units**) |
|------|------------------------------------|
| 1 SPAWN | `u16 angle, f32 x, f32 y, varint food, u8 skin, u8 flags, [u8 if flags&2], [u8 if flags&4], f32 baseRadius, varint nPath (≤1000), nPath×(f32,f32), [u8 nameLen + name if bytes remain]` |
| 2 UPDATE | `u16 angle, u8 flags (bit0 boost, bit1 hasPos), [f32 x, f32 y]` |
| 3 CLEAR | — |
| 4 SYNC | `u16 angle, f32 x, f32 y, varint food, u8 flags, [u8 if &2], [u8 if &4], f32 baseRadius` |

Client callbacks: snakes are created only by `onSpawn` / initial state. `onUpdate` and `onSync` ignore unknown ids
(`const w = t.get(u.id); if (!w) return;`).

Observed in captures (2026-12-18, 8,934 frames, 247 other players):

- One `'T'` frame per server tick (20 Hz): `serverTime` steps 50 ms (42–58 ms), `seq` +1 per frame. Arrival at the harness lags the best case by p50 19 ms, p90 0.31 s, p99 1.6 s, max 2.9 s, with frames bunched after stalls. So the time base for analysis is the tick label, not arrival time.
- Tick labels are consecutive except for two events. Both showed as one skipped label followed by the same label on two consecutive frames (`seq` had no gap), but the server did different things. Our own snake's per-tick position and the SYNC positions settle which:
  - **Label error:** physics advanced one tick per frame, and the first frame of the pair carried tick N−1 under label N. With one tick per frame, every SYNC fits within 0.007 u; reading the labels as given misses by 2–14 u.
  - **Double tick, then a resend:** the server ran two ticks before the first frame (our snake moved 13.85 u, two cruise steps), so tick N−1 was never sent. The second frame repeats tick N: our position and all 12 headings (ours included) are identical, with a different set of SYNC entries. The labels are right.
  
  `scripts/lib/tracks.js` (`tickLabels`) separates the two by comparing the frames' state (headings and our position). Identical means resend; changed means relabel to N−1. Any other duplicate is marked suspect: headings kept, positions not used as anchors.
- Our own snake gets an `UPDATE` with position every tick. Other snakes get `UPDATE` with heading and boost flag only, plus a `SYNC` with position every 10–11 ticks. `SPAWN`/`SYNC` carry no boost flag: their flag byte is the client's `cashoutFlags` (`&2` countdown follows, `&4` cash-out window follows).
- **Server motion rule (exact):** each tick the heading changes first, then the head moves `speed / tick_rate` along the new heading, at `boost_speed` if that tick's boost flag is set, else `base_speed`. Dead reckoning with this rule from one `SYNC` to the next was checked over 6,450 intervals of ≥ 5 ticks: median miss 0.004 u, p99 0.010 u (f32/u16 quantization). Only 3 intervals miss by more than 0.05 u (max 3.1 u), and all 3 cross the one tick the server never sent, whose heading is unknown. The other integration orders miss by 7–16 u.
  - **A later capture (2026-12-18 13:55, 8,043 frames) breaks the "always exact" reading.**
    - **Duplicate labels, all resends.** 33 duplicate tick labels appeared, against 1 in 7,001 frames before. Each was a resend: own position and every heading identical. In the one event traced, the label after the pair was skipped (N, N, N+2). Syncs whose interval crosses such an unsent tick missed by p50 0.04 u, at most 7.6 u (n 313). The unsent tick's heading is not on the wire, and the tracker interpolates it.
    - **Whole-step misses on regular frames.** 36 of 8,047 intervals with regular frames (consecutive seq and tick, server time 47–53 ms apart) missed by exactly one step: 6.93 u cruising or 13.59 u boosting. Some instead missed by one step taken on a heading one tick off: 1.9 u cruising and 3.0 u boosting, one turn limit per tick. The cause is unknown. The snakes involved ranged from fresh spawns (food 10–15) to one in its own collect (food 609).
    - **Combined, the 3 captures with frames (15,044 frames, 15,191 regular intervals):** p50 0.0035 u, p99 0.0096 u, and every miss is within one boost step, 13.6 u. Each miss is corrected at the next `SYNC`, 10–11 ticks later. `test/v43.js` C2/C3 check exactly these properties.
    - **Server time does not explain the misses.** Scaling the step by the server-time gap between frames fits worse: p50 0.0072 u, max 13.7 u.
  - **The 2026-12-18 17:02 survival capture (255,570 'T' frames over all captures, 250,835 regular intervals: p50 0.0033 u, p99 0.0093 u) adds two exceptions.**
    - **All-zero `SYNC` before a clear.** At c0 tick 13837989 a 148-food snake got a `SYNC` with angle 0, x 0, y 0, food 0, flags 0, 718 u from where it was, and a `CLEAR` the next tick. Read as a position, it puts the snake at the map centre for a tick. The tracker drops the track instead (`isRemovalSync`); C3 skips such entries (1 in all captures).
    - **One miss over one boost step on a regular interval:** 14.07 u at c0 tick 13843368, a 97-food snake boosting and turning 13° per tick. Cause unknown. C3 now bounds misses at two boost steps (27.2 u) and prints how many exceed one.
- **Maximum turn rate (empirical, `npm run tracks` refits it):** below the cfg `turn_rate`, linear in `baseRadius` r:
  cruise `ω_max(r) ≈ 7.466 − 0.1415·r` rad/s, boost `≈ 0.850 × cruise` (separate fit: `6.333 − 0.1193·r`). Residuals ≤ 0.31%. The fit covers r 13.1–18.4 cruising and 13.1–18.9 boosting.
  Our own snake, grown to food 776 in later captures, follows the same line up to r 21.6 cruising and r 20.9 boosting (per-bin residual −0.5% to +0.2%). A refit on 5 captures (741 players) gives `7.4679 − 0.14152·r` (residual 0.28%) and `6.3406 − 0.11981·r` (0.35%), boost/cruise 0.8502: within 0.05% of the first fit.
  In food terms, r is 13.14 at food 10, 18.38 at 415, 18.87 at 472 and 21.67 at 771 (monotone, roughly `1.972·(food + 244)^0.345`, ±0.19 u).
  - **Past r 21.6 the line no longer holds.** One life on 2026-12-18 grew our snake to food 14,108 (r 53.6) over 45.8 min. In 1 u radius bins (460–4,800 ticks each), the largest per-tick cruising turn was:

    | r | 22 | 25 | 28 | 31 | 34 | 37 | 38–53.6 |
    |---|---|---|---|---|---|---|---|
    | rad/s | 4.287 | 3.739 | 3.231 | 2.648 | 2.067 | 1.467 | 1.348 |
    | the line | 4.354 | 3.930 | 3.505 | 3.081 | 2.656 | 2.232 | 2.09 → −0.12 |

    - The rate falls faster than the line, then is flat at 1.348 rad/s from about r 37.6. Boosting is flat at 1.145 (× 0.849).
    - The bot's own snake now follows this table (`OWN_TURN_TABLE`, v4.3.1). Before, it followed the line with a floor of 1.5 rad/s, which overestimated its turn by up to 59% (at r 37.6: 2.147 against 1.348 rad/s) and by 11% past r 43.
    - Enemies keep the line clamped at r 21.6, which overestimates a big enemy's turn, the cautious side.
  Extrapolated to r = 10 (`head_radius_base`), the cruise line gives 6.05 ≈ `turn_rate`. Larger snakes are extrapolation.

**Legacy foods `'F'` (op 70, ver 6)** — `_parseLegacyFoods`: `u8 70 | u8 6 | varint seq | varint prevSeq | varint serverTime | varint tick | varint foodVersion | varint nAdd`,
then per add `varint id, i16 x/10, i16 y/10, u8 value`, then `varint nRemove` and that many `varint id`.
Initial food comes from JSON `initial_state.foods` / `foods_snapshot.foods` (`{id, x, y, value|v}`); JSON `foods` / `foods_diff` use `added` (or `foods`) and `removed`.
Live: removes always name known ids. 280 of 7,936 adds (3.5%) re-send a pellet that is already present, always with the same value and the same position (within the 0.1 u quantization).

**Minimap `'M'` (op 77, ver 1)** — `_parseMinimap`: `u8 77 | u8 1 | varint seq | u16 n`, then per snake `i16 x/8, i16 y/8, u8 flags` (`&3` size class, `&4` cashing out, `&8` golden ball). No ids.
The seq-0 frame of each connection carries ~1 KB more after the list, which the client does not read.

**Welcome cfg values (live, 2026-12-18):** `world_half_size 3000`, `tick_rate 20`, `segment_spacing 6`, `initial_segments 30`,
`head_radius_base 10`, `head_radius_max 110`, `radius_growth_exp 0.35`, `base_speed 138.516`, `boost_speed 271.796`,
`turn_rate 6.09`, `food_small_radius 12`, `food_big_radius 24`, `cashout_min_food 500`. Speeds are **units per second**. Our snake's per-tick steps match them exactly: 138.5 cruising (n 8,172) and 271.8 boosting (n 673). An earlier estimate over 3–4 s windows, 131.6 / 245, was low.
`turn_rate` is rad/s, but real snakes turn slower (maximum turn rate above). The smallest turn radius v/ω is ≈ 25 u cruising and ≈ 57 u boosting at r 13.1; at r 18 it is ≈ 28 u and ≈ 65 u.

**Snake objects** (`window.gameSnakes` values): `path` is a polyline **tail → head** with vertices only at bends (2–22 seen);
for remote snakes the last vertex is the head, for the local snake it trails the client-extrapolated head by ~25–35 u.
Body length ≈ 50 u at food 10 and ≈ 400 u at food 280. `baseRadius` 13.1 → 17.1 over the same range.

**Other live messages:** `economics_info {entry_fee, pellet_price, big_pellet_price}` (demo: fee 0), `leaderboard {top:[{id,name,food_held}]}`
(lobby-wide top 10), `server_caps` (fair-play notice: bots, scripts, assisted input, modified clients and decoding or replaying game traffic are prohibited; paid prizes come from other players' entry fees),
`golden_ball_{announced,countdown,spawned,picked_up,dropped,cashed_out}` (x, y, value / snake_id).
Food pellets carry value 1 or 3 (remains).

**Legacy kill `'K'` (op 75, ver 1)** — `_parseLegacyKill`: `u8 75 | u8 1 | varint seq | u8 len victimId | u8 len victimName |
u8 len killerId | u8 len killerName | f32 x | f32 y | varint tick` → `onKill({victimId, victimName, killerId, killerName, x, y, tick})`.

**No self-collision.** In 6 captured lives (peak food 237–623), our head came within 2 radii of our own trail on 1,147 ticks. The trail counted was from 6 radii of path behind the head to `bodyLen(food)` (body length from food, as in `scripts/deaths.js`), and the closest approach was 0.1 u. None of those lives ended there; each ended in a collect or at the end of the run. The client shows "head on" when the killer is our own name or empty; no such death has been seen.

**Boost:** `BOOST_DENIED` reason byte 1 = `low_food`. Boosting 3 s at food 13 cost ≤ 1 food in one probe. In the captures (2026-12-18), our snake's boost runs of 10 or more ticks cost no food in any food range, 34.1 s in all, 4.5 s of it at food 500+.

**Collect (cash-out)**, from the client bundle (`reference/main-yApYQoUP.js`, `wsManager` / `_handleJson`) and its locale strings ("Press COLLECT, survive 30 seconds, then cross the edge during the 15-second exit window"):
- **send:** `{"type":"cashout"}` (`wsManager.sendCashout()`).
- **recv, rule:** `cashout_rule {cashout_min_food, cashout_multiple, …}` once per connection (live: `cashout_min_food` 500, `cashout_multiple` 50).
- **recv, ours:**
  - `cashout_response {success, reason, cashout_multiple, cashout_min_food}`
  - `cashout_window_open`
  - `cashout_cancelled {reason}` (e.g. `food_below_minimum`)
  - `cashout_expired`
  - `cashout_success {snake_id, name, amount, claim_token}`
- **recv, any snake:** `cashout_success` also arrives for other snakes (compare `snake_id`), as do `cashout_started` / `cashout_resolved` / `cashout_completed`. `SPAWN`/`SYNC` flags `&2` / `&4` and minimap flag `&4` mark snakes in a collect.
- **Success overlay:** `#cashout-success` ("WIN COLLECTED"), with a Play Again button.
- **Observed live (bot 4.3.0, 2026-12-18, 2 collects, both won):**

  | Time | Message |
  |---|---|
  | 0.0 s | send `cashout` |
  | 0.1 s | recv `cashout_response {success: true}` and `cashout_started {amount}` |
  | +29.9 s and +30.0 s after `cashout_started` | recv `cashout_window_open` |
  | 4.2 s and 5.2 s after the window opened | head crosses the wall; recv `cashout_success {amount}` |

  - In the first collect, `cashout_completed` came 0.3 s before `cashout_success`.
  - The client answers `cashout_success` with its own `{"type":"cashout_ack"}`. The bot does not send it.
  - Pellets eaten during the countdown still count, and the amount followed them.
  - The socket closed 3.7 s and 4.3 s after the success. A free Play Again started the next life on a new connection 1.5 s and 2.2 s later (welcome).
  - The `amount` values are the demo's play money: 1623 → 1869 while food rose from 543 to 623 during the countdown, and 1545 → 1566 from 515 to 522.

**Latency (measured 2026-12-18 from this host, `wsManager.getPing()` 511–621 ms):**

| What | How it was measured | Value |
| --- | --- | --- |
| Input → server heading, network level | `framesent` 0x49 vs `'T'` heading at `framereceived`, minimum angular error | 600–800 ms |
| Input → heading in the bot's view | death-trace ticks, observed turn direction agrees with the command sent L earlier (peak 75%) | 600–700 ms |
| Receive gaps > 250 ms | `framereceived` per connection, 6 min | ~90 per run, typical 400–600 ms, up to 3 s |

Several receive gaps coincide with send gaps of the same length; the network events alone do not show whether those are network or browser stalls.

## Arena border (`border_state`)

From the border object in `reference/food-fx-Cd3mcVFL.js` (`apply` / `tick` / `bounds` / `ttc`):

- Fields: `half_size`, `target_half_size`, `map_half_size`, `speed` (u/s), `pending` (`"shrink"` | `"grow"` | `""`),
  `pending_target_half_size`, `starts_in_sec`. Example: `{"half_size":1224.9,"target_half_size":1224.9,"map_half_size":3000,"speed":0,"pending":"","starts_in_sec":0}`.
- The arena is a **square**: `bounds()` = `±half` on both axes; `ttc()` uses `max(|x|,|y|)`.
- **Wall death (`HIT BOUNDARY`) is the head centre crossing `±half`; the radius does not count.** In the last 'T' frame before
  each of 3 boundary deaths, the centre was 6, 2 and 5 u inside (radius about 13, 34 and 42; captures 20261218-153444 c0 and
  c1, 20261218-170213 c2); one more tick of travel (6.9 u) crosses. The bot's margins (`borderHard`, `recoveryGap`) still
  count the head radius, which leaves a 4,500-food snake (head radius 44) about `borderHard` + 44 u of room; `wallKillGap` is the centre rule.
- `tick(dt)`: while a change is pending, `half` does not move and `startsIn` counts down. When a pending **shrink**
  reaches 0, `target = pendingTarget` and `speed = shrinkSpeed`. A pending **grow** is not applied by the client.
  With nothing pending, `half` moves toward `target` at `speed`.
- `shrinkSpeed` is learned from the last shrinking state (`target < half` with `speed > 0`); default `If = 15` u/s, restored by `reset()`.
- Observed live (13 demo captures, 47 lives, 2026-12-17/18): `half_size` was 1224.9, 1298.7 or 1365.4 (`map_half_size`
  3000, so the welcome `world_half_size` is not the playable area). Changes seen: after a pending `grow`, target 1298.7 at
  40 u/s from 1224.9; after a pending `shrink`, target 1224.9 at 15 u/s.
- Spawns: 27 of 47 lives began 180–232 u inside the border (17 at 180–182 u), the rest 260–1180 u inside. Fresh snakes
  share that ring, so a ring spawn starts crowded and next to the wall. A new snake faces the centre: our first heading
  pointed exactly at (0, 0) in 44 of 47 lives, and 36 of 48 other snakes' SPAWN entries on the ring did the same.

### Start of a connection (19 demo captures, 64 lives, 2026-12-17/18)

- Order: `searching_spawn`, `welcome` (our `id`, spawn `x`/`y`), `server_caps`, `border_state`, `economics_info`,
  `reconnect_info` `{grace_seconds: 45, resumed}`, `initial_state` (all snakes with `x`, `y`, `angle` in radians,
  `food_held`), `cashout_rule`, then binary frames. `initial_state` came 0.00–0.15 s after `welcome`.
- Our `initial_state` position equals the welcome's in 64 of 64 lives. Its `angle` points from there to (0, 0), within
  0.1°, in all 61 fresh spawns. The other 3 were `resumed: true` reconnects: same snake id as before, with the heading
  it had before the drop.
- The client's first `0x49` frame left before `initial_state` arrived in 47 of 64 lives. It carries `getInput()`, which
  aims from the head to the pointer's world position, whatever the snake's heading. In one life it left 0.26 s after
  `welcome` at 219° while the snake faced 33°. No frame was then recorded in either direction for 3.5 s (the next
  received frames came as one burst), and the server ran the snake 192 u into the border (`HIT BOUNDARY`,
  cap-20261218-034032 c0).

### Demo session limit (survival runs 3 and 4, 2026-12-18)

- A demo session has a time limit. After it, a new life does not start: the game frame shows **Game could not start —
  Your demo session has ended. Return to the casino lobby to start a new demo.** with a **Back to Casino** button
  (run 4, 62 min after entering demo mode; `live-out/live-report.json` → `recoveries[].gameText`). Run 3 stopped on the
  same Back to Casino panel 103.8 min in.
- New lives started 34 min (run 4) and 43 min (run 3) after entering demo mode, so the limit lies between 43 and 62 min.
- A life already running is not ended by it: run 3's third life started at 43 min and lived to 103.8 min; run 4's fifth
  ran from 34 to 62 min.
- Entering demo mode again from the lobby starts a new session (`STUCK_S` in `scripts/live-demo.js`; run 4's sixth life).
