# Testing ts-drp with games

Use Node 24 and the repository's pnpm version. Run the browser suites **one at a time** on an otherwise idle host. They share local relay ports.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
pnpm exec playwright test -c playwright.chess.config.ts --workers=1 --repeat-each=3
```

## Play a short chess match

```sh
CHESS_MANUAL=1 pnpm exec playwright test -c playwright.chess.config.ts --headed
```

Leave the inspector paused to play in the two browser contexts. You can also open the Chat demo with `?chess` in two profiles.

1. Choose **Play White**. Copy the signed invite to the second browser and choose **Join or resume**.
2. Copy the new player's ID back to White. Choose **Seat Black**. Black needs both the permission change and a share of the room's capacity. The chess host schedules both checkpoints immediately. Ordinary Chat keeps its normal policy.
3. Select a piece, then a highlighted destination. To promote, choose the piece before selecting the destination. The board turns around for Black. Expand **Position** to compare FEN.
4. Reload Black's tab and choose **Join or resume**. Keep the original invite if the browser does not retain session storage.

The browser test plays through checkmate. It checks each position against a fixed FEN, verifies the two squares and the final move list, tries an illegal destination, stops Black's worker after four plies and plays White's fifth ply during the outage. Black must resume with the same ID and recover the move. The log measures time from clicking the destination until both peers show the position. The fifth move includes rejoining.

The game runs over the Chat worker's signed messages. [chess.js](https://github.com/jhlywa/chess.js) reconstructs the board in ply order. Each move names its starting position, player via the authenticated author, and destination. Repeated identical moves are harmless. Gaps and conflicting records stop play at the last verified position. This is a cooperative two-player demo. The rules run on each client and the room must retain the whole match. Start a fresh room for a new game. The demo uses a device-local IndexedDB room head unless the host supplies one. Clearing or rolling back the whole browser profile also affects that local protection. Set `CHESS_EXTERNAL_HEAD=1` to exercise the test host's independent authority.

## Crimson co-op

Install Git and uv, then prepare the pinned [banteg/crimson](https://github.com/banteg/crimson/tree/807a1347e75cb13d5a6b861b86f1fe02a8bc05cd) verifier once. The script creates a new checkout and a frozen Python environment outside this repository. Use a fresh path. Reuse the same exported variable for later tests.

```sh
export CRIMSON_ROOT="$HOME/crimson-ts-drp"
bash scripts/prepare-crimson.sh
pnpm exec vitest run tests/crimson-replay-native.test.ts --no-coverage
pnpm exec playwright test -c playwright.crimson.config.ts --workers=1 --repeat-each=3
CRIMSON_SPLIT=1 pnpm exec playwright test -c playwright.crimson.config.ts --workers=1 --repeat-each=3
```

The native test is opt-in via `CRIMSON_ROOT`. It runs both writers across four intervals where the creator has moved ahead of its peer. In every 53 datagrams per sender the fixture withholds two consecutive ones, then injects one of them late. Each datagram carries up to four ticks. Both reconstructed streams go through the upstream checkpoint and end-result CLI checks. Timing here includes two peers on a single Node event loop, deliberate loss and the fixture's handover. Use the browser suite to evaluate responsiveness.

### What the browser measures

Each Chromium context runs an Arena room worker and owns just its player's input stream from `rules2-survival-coop.crd`. Both send one packet every 16 ms for 2,050 ticks. The unreliable sequenced WebRTC channel carries the next input requested by the peer and up to 49 following captured inputs. Each packet acknowledges the contiguous prefix received in the other direction. A sender keeps transmitting through the end of the match so a lost final input can be repaired. Packets stay under the Arena channel's 1,024-byte limit. Conflicting copies or any gap remaining at the end fail the test. Sequence and authority checks still apply across handovers. The log includes rejected frames and delivery counts, so a complete replay can be distinguished from lossless transport.

Each peer waits for both controls and steps its own upstream simulation over a private loopback WebSocket. Each local socket connects one tab to its simulator. All remote input still travels through ts-drp over WebRTC. The driver discards the original inputs before starting, compares the state against the upstream checkpoint at every tick and checks the final run result. Browser code also compares reconstructed control bytes. A version warning is expected for this older recording. A mismatched checkpoint fails the test.

During play the host writes four durable markers derived from the last simulated peer aim and rolls the room over after each. Both replicas must reach epoch four with the same markers. Split mode uses another enrolled worker and room for live controls. Both players complete the input room's enrollment checkpoint before the first key press. This avoids a pending idle checkpoint during play. Separate rooms require separate membership management.

- **delivery** measures sender capture to the remote input callback, including any wait for a redundant copy.
- **usable** measures capture to the first remote animation frame showing a verified simulation update that includes the tick. During catch-up several ticks can appear together.
- **scheduled** starts at the tick deadline, including late capture. Each direction must meet p95 ≤ 50 ms, p99 ≤ 100 ms and maximum ≤ 200 ms. These are chosen local regression budgets, roughly three, six and twelve frames at 60 Hz.
- **closing** isolates scheduled ticks during durable writes and rollovers. **capture** isolates sender scheduling delays.
- Each player also presses and releases W and clicks before the replay. In a separate initial simulation, each remote peer must see upward movement, zero displacement on release and one shot fired, each within 200 ms of the browser event. This separate input smoke test leaves the reference stream unchanged.

Playwright tracing is disabled for this timing suite. Raw timestamps, gestures and checkpoint windows are written to `test-results/**/input-timing.json`. If a recorded session fails during play or rollover, check `input-timing-incomplete.json` for confirmed edits and the last available view and timings on each player. A missing view means that page could no longer answer. Copy the files before running another Playwright suite. The nightly workflow retains the timing files.

Both browsers share one host clock. The display shows health and tick progress. These measurements include the Python bridge and checkpoint comparisons. The default run uses headless simulations, with optional rendering and longer sessions described below.

### Continuous play and graphical verification

For a fixed roster, use separate rooms for controls and durable world edits. Complete the input membership checkpoint before accepting input. Run the continuous scenario on an idle machine. It takes about 14 minutes plus setup. The nightly job runs this after the short replays and preserves the timestamps.

```sh
export CRIMSON_SOFTWARE_HUD=1
CRIMSON_MATCHES=25 CRIMSON_SPLIT=1 pnpm exec playwright test -c playwright.crimson.config.ts --workers=1
```

On a CPU-only host, `CRIMSON_SOFTWARE_HUD=1` removes the Arena WebGL launch options and disables Chromium GPU acceleration for the 2D browser status display. The nightly Linux runner uses this setting. The browser still updates on every animation frame. The native game windows use their own OpenGL renderer. Unset it to compare the default Arena browser configuration.

Two browser contexts keep the same room workers, membership and input streams across 25 consecutive 2,050-tick matches. Only the game simulation resets between matches. The two players alternate 300 durable edits, one due every 2.6 seconds. Each edit uses the last verified remote aim, occupies a unique cell, and triggers a rollover. Both clients check the complete set of cells after every rollover. The test checks the same latency bounds for **each match** and for the session. It fails if an edit starts a full interval late or if a rollover still needs confirmation at the end of scheduled play. The log reports pending rollovers, start lag and storage estimates. The raw JSON includes the due time, start, seal duration and both confirmations. Split mode keeps time-sensitive controls off the world worker while that worker persists edits.

On a Linux host with iproute2, netem and user network namespaces, add controlled UDP delay. All fixtures run inside a private namespace. The default is 5 ms with 1 ms of normally distributed jitter in each direction. Check the final netem packet counters to confirm the link was exercised. This measures a reproducible delay model on one clock. A direct Internet path requires separate testing.

```sh
CRIMSON_SPLIT=1 CRIMSON_MATCHES=25 bash scripts/test-crimson-delay.sh
CRIMSON_SPLIT=1 CRIMSON_DELAY_MS=20 CRIMSON_JITTER_MS=4 bash scripts/test-crimson-delay.sh --repeat-each=3
```

For a short match across two machines, see [the remote setup and clock checks](crimson-remote.md). Both peers run their own browser and game verifier.

For full rendering, use a graphical desktop and a local, permitted installation containing `crimson.paq`. The adapter supplies no game assets and opens no audio device. Keep the pinned verifier environment from the setup above. The fixture opens two 800 × 600 Raylib windows and waits for the first draw before measuring interactive latency.

```sh
export CRIMSON_ASSETS_DIR="/path/to/installed/graphics"
export CRIMSON_GRAPHICS=1 CRIMSON_SPLIT=1 CRIMSON_SOFTWARE_HUD=1
# Leave LP_NUM_THREADS unset for automatic sizing on CPU-only hosts.
# Each renderer uses half the available CPUs, with a maximum of four threads.
CRIMSON_FRESH=1 pnpm exec playwright test -c playwright.crimson.config.ts --workers=1 --output=test-results/fresh
CRIMSON_FRESH=1 CRIMSON_NATURAL=1 pnpm exec playwright test -c playwright.crimson.config.ts --workers=1 --output=test-results/natural
CRIMSON_MATCHES=25 pnpm exec playwright test -c playwright.crimson.config.ts --workers=1 --output=test-results/rendered
```

The fresh-input session uses browser key, pointer and button events driven by Playwright for 32.8 seconds. Each player presses and releases a movement key and the fire button once a second, turning after two strides to cover a larger area. If both players die and the game winds down before tick 2,050, the pinned driver rejects the remaining inputs. The session fails even if both viewers agree on every completed checkpoint. In the default short scenarios, each replica must confirm every marker’s position, height and style after each of the four seals before scheduled play ends. A third driver independently replays the two captured streams. The audit verifies every simulated checkpoint, the result, aim and button transitions, and final framebuffer agreement. It applies the 50/100/200 ms budgets to key and button events through remote native render completion as well as to scheduled updates through the next browser frame. The 25-match session uses recorded inputs with separate checks against the reference game at every tick. The recorded test applies the same limits separately to native render completion and to the browser frame that follows it, for both players and every match. When a draw covers several ticks, each one is measured from its original deadline. The native viewer advances the survival XP counter once per tick, including ticks between draws, so different rendering schedules show the same count. Both runs save per-seat render timestamps and sampled framebuffer hashes. Physical input latency and monitor scanout require separate instrumentation.

With `CRIMSON_NATURAL=1`, the fresh-input test leaves the world on the shipped Arena rollover policy. The two players alternate 48 distinct world placements at 500 ms intervals, with height taken from their current aim. Each writer schedules independently of outstanding confirmations. Both players must write before and after an automatic world epoch change. Both UI projections must show every placement before the 32.8-second deadline, and the final refreshed states must agree on the epoch and all cells. The fixed input room still checkpoints once before play in split mode.

In this mode `fresh.json` records each placement’s scheduled time (`due`), call (`before`), return (`issued`), first UI projection at each seat (`observed`) and the later projection (`bothSeen`). The placement epoch is the writer’s cached epoch when calling. Projection delivery can precede issue completion. Neither timestamp measures a completed seal or a displayed pixel. The log records the epoch changes seen by each UI. Use the existing native audit for key and fire latency. The default four forced checkpoints and the 300-epoch endurance test remain separate.

The two players join the input room before opening the world. This keeps a slow connection during setup from leaving the world idle long enough to seal an extra epoch. During play the browser sends each complete pair of inputs to its local viewer as soon as it can, even while the previous frame is drawing. At most 50 ticks can await confirmation. The viewer drains only requests already waiting, simulates every tick in order and confirms the batch after drawing. Several ticks can therefore share one visible frame. Use the event latency and frame logs together when judging responsiveness.

If the native viewer stops while stepping fresh inputs, look for a `stopped` row in each `graphics-*.jsonl`. It records the attempted tick, viewer position, stop reason and original driver error when available, partial result and both players’ inputs through the attempted tick. On an interrupted fresh session, `input-timing-incomplete.json` also retains browser events, sampled local inputs, cached views, timings and confirmed edits from the responding pages. Compare the two input prefixes and checkpoint hashes before drawing conclusions about a transport failure. An interrupted run still fails verification.

### Comparing the release budgets

With the same installed verifier, graphics paths and Linux prerequisites, use a fresh output directory for each trial. Run these separately on the same machine. Set `CRIMSON_DELAY_MS=1` and `CRIMSON_JITTER_MS=1` to reproduce the low-delay Boat trials. The delay script defaults to 5 ms plus 1 ms jitter.

```sh
python3 scripts/test-crimson-release.py natural test-results/natural-idle --competitors 0
python3 scripts/test-crimson-release.py natural test-results/natural-load --competitors 6
python3 scripts/test-crimson-release.py forced test-results/forced-idle --competitors 0
python3 scripts/test-crimson-release.py forced test-results/forced-load --competitors 6
```

The runner uses the two local graphical viewers, separate input and world rooms, and a software HUD. The loaded trials start six ordinary CPU-bound processes on the same host and record CPU ticks in `cpu.csv`. The natural run lasts one match. The forced run uses the existing 25-match schedule with one seal per edit. Avoid running on a shared workstation.

A pass requires **both** the original Playwright result (including replay and frame checks) and the extra timing check. The latter requires each writer’s median from call to both confirmations below 500 ms, every scheduled edit starting less than 100 ms late, no edits pending at the scheduled end, and browser latency at or below 50/100/200 ms for p95/p99/maximum for each player in each match. Natural confirmation uses both UI projections and the call return. Forced confirmation requires both replicas at the requested epoch.

Inspect `budget.json` even on timing failure. The median averages the two middle samples. The report also includes the nearest-rank p50 used in earlier comparisons. An interrupted run without a complete trace fails. To evaluate only the saved timing data use `pnpm tsx scripts/check-crimson-budget.ts natural PATH/TO/fresh.json` or `pnpm tsx scripts/check-crimson-budget.ts forced PATH/TO/input-timing.json`. This offline check cannot establish a Playwright or native viewer pass by itself.

## Boat measurements, 2026-12-26

Chromium ran on one four-vCPU, 8 GB Boat VM with Node 24.22, Python 3.14 and local WebRTC fixtures. The baseline used the storage package from `9ef14aa45`, rebuilt under the same game harness. The other rows use the revised OPFS scheduler. Previously, chains of immediately resolved storage promises could occupy the worker through checkpoint work. In a dedicated OPFS worker, completed operations now let the event loop run after a 2 ms slice. SQL transactions and commit hooks still finish synchronously before yielding.

Every row uses the two live headless game simulations. The first comparison tested browser gestures in a separate echo check. Subsequent runs also stepped an initial game session with those gestures. The table reports the slower direction for each run's scheduled p95 and the worst p99, maximum and checkpoint p95 across all three runs. Times are in milliseconds. Checkpoint p95 is diagnostic. The gate covers the whole session.

| Setup                               | p95 across runs        |   p99 |   Max | Checkpoint p95 | Passed |
| ----------------------------------- | ---------------------- | ----: | ----: | -------------: | -----: |
| Original storage, one room          | 36.8 / 58.3 / 71.8     | 107.4 | 171.4 |          108.4 |    1/3 |
| Revised storage, one room           | 42.3 / 39.7 / 48.3     |  76.8 | 161.8 |           66.8 |    3/3 |
| Revised storage, two rooms          | 38.4 / 55.5 / 58.6     |  95.4 | 190.3 |           42.4 |    1/3 |
| Game actions, one room, tracing on  | 45.8 / 58.5 / 94.7     | 136.3 | 213.6 |          111.5 |    1/3 |
| Game actions, two rooms, tracing on | 87.2 / 108.3 / stalled | 225.0 | 330.5 |           86.6 |    0/3 |
| Game actions, one room, tracing off | 34.8 / 33.3 / 30.6     |  52.5 | 140.2 |           47.5 |    3/3 |

During development, an initial single-room run also missed the p95 limit at 50.2 ms. Runs with tracing varied widely as VM load changed. The observations alone cannot isolate a causal effect size for tracing or the scheduler. The stalled two-room run stopped at tick 1,777. Its row reports timing only for the other two runs.

The runs above used a fixed 12-tick history. A longer gap could block both players permanently. The final integration sends from the oldest unacknowledged input. The regression in `tests/crimson-controls.test.ts` drops 131 successive packets and the last packet and verifies both peers' complete inputs. This restores continuity, while late ticks still fail the browser budget.

### Follow-up with acknowledgements

These runs use the same 50/100/200 ms limits. The host reported CPU steal via `vmstat 2`, the percentage of virtual CPU time taken by other workloads. Averages here include browser startup. Each row is a separate time window. The gap between light and heavy contention was larger than the difference between room layouts.

| Storage and layout                         | Mean steal | Scheduled p95 by run | Worst p99 |   Max | Passed |
| ------------------------------------------ | ---------: | -------------------- | --------: | ----: | -----: |
| Revised, one room under contention         |      14.2% | 66.7 / 65.4 / 93.7   |     203.3 | 450.5 |    0/3 |
| Revised, two rooms with idle checkpoint    |       6.4% | 108.4 / 27.8 / 28.2  |     185.4 | 333.7 |    2/3 |
| Original, one room                         |       1.2% | 38.7 / 28.8 / 25.7   |      68.5 | 134.7 |    3/3 |
| Revised, one room                          |       0.7% | 23.9 / 29.4 / 25.4   |      44.8 | 128.2 |    3/3 |
| Revised, two rooms with enrollment settled |       2.8% | 25.4 / 26.8 / 25.5   |      34.1 |  45.2 |    3/3 |

All the acknowledged runs in the table reconstructed all 2,050 states on each peer, including the runs that failed timing. The two light-load batches with revised storage also exercised 36 keyboard and pointer actions. The slowest remote action took 35.2 ms. In the split layout, completing the input checkpoint before accepting controls added 731–791 ms after joining the input room. This time excludes establishing its second connection. The world still carried the same four writes and rollovers.

For a fixed roster, the separate input room kept the biggest observed pause lower in this sample. The default shared room exercises rebinding as part of the latency check and requires one membership lifecycle. Neither setup establishes a latency guarantee on a busy device. Keep monitoring tail latency independently of replay correctness.

The native fault test withheld 156 datagrams, delivered 78 of them late, and matched every checkpoint and the recorded final result on both sides (19 kills, 1,067 XP, 80 shots fired, RNG state 3124925332). The three standalone chess runs reached Black's first turn in 2.26–3.35 s after the seat grant, including White's first move. An earlier run using Chat's ordinary idle scheduling took 33.75 s. Black's interrupted turn recovered the missing move in 3.56–5.02 s, including reload and rejoin.

A separate experiment connected each page directly to its local simulator over a loopback WebSocket. The shared-room p95 values were 25.7, 30.3 and 65.4 ms with 8.2% mean steal. Two runs passed. The slowest tick took 242.8 ms. Bypassing Playwright on every simulation step did not eliminate the load-sensitive tail. The current fixture uses loopback sockets so Playwright can drive the controls separately from simulation and rendering.
