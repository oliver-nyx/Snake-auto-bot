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
- **Maximum turn rate (empirical, `npm run tracks` refits it):** below the cfg `turn_rate`, linear in `baseRadius` r:
  cruise `ω_max(r) ≈ 7.466 − 0.1415·r` rad/s, boost `≈ 0.850 × cruise` (separate fit: `6.333 − 0.1193·r`). Residuals ≤ 0.31%. The fit covers r 13.1–18.4 cruising and 13.1–18.9 boosting.
  Our own snake, grown to food 776 in later captures, follows the same line up to r 21.6 cruising and r 20.9 boosting (per-bin residual −0.5% to +0.2%). A refit on 5 captures (741 players) gives `7.4679 − 0.14152·r` (residual 0.28%) and `6.3406 − 0.11981·r` (0.35%), boost/cruise 0.8502: within 0.05% of the first fit.
  In food terms, r is 13.14 at food 10, 18.38 at 415, 18.87 at 472 and 21.67 at 771 (monotone, roughly `1.972·(food + 244)^0.345`, ±0.19 u).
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

**Boost:** `BOOST_DENIED` reason byte 1 = `low_food`. Boosting 3 s at food 13 cost ≤ 1 food in one probe.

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