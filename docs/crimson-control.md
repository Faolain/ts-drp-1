# Compare Crimson with and without ts-drp

Use the [pinned graphical setup](game-replay.md#continuous-play-and-graphical-verification) on a single Linux desktop. Both commands need the same `CRIMSON_ROOT`, `CRIMSON_ASSETS_DIR` and display. Run them sequentially. The second command needs the completed match trace even if Playwright reported a timing failure. Preserve both exit statuses.

```bash
set -eu
export CRIMSON_GRAPHICS=1 CRIMSON_FRESH=1 CRIMSON_MATCHES=1
export CRIMSON_SPLIT=1 CRIMSON_SOFTWARE_HUD=1 LP_NUM_THREADS=4
export CRIMSON_DELAY_MS=1 CRIMSON_JITTER_MS=1
unset CRIMSON_REMOTE_SIMULATOR CRIMSON_CACHE_SPRITE_COLOURS
out=$(mktemp -d)
echo "$out"
live=0
bash scripts/test-crimson-delay.sh --output="$out/live" || live=$?
control=0
timeout -k 10s 180s "$CRIMSON_ROOT/.venv/bin/python" tests/fixtures/crimson/graphics/control.py \
  "$out"/live/*/fresh.json "$out/control" || control=$?
echo "Playwright exit $live, comparison exit $control"
test "$live" = 0 && test "$control" = 0
```

GNU `timeout` bounds the comparison, including viewer startup. It sends the process group a termination signal after 180 seconds and stops any remaining processes ten seconds later. A timeout fails the comparison.

The delay script requires Linux user network namespaces, iproute2 and netem. Its private namespace applies 1 ms of delay with 1 ms of normally distributed jitter to UDP. Check its packet counters. For an unshaped run, use the [ordinary graphical Playwright command](game-replay.md#continuous-play-and-graphical-verification) with the same output path.

For a CPU contention comparison on a disposable machine, repeat the whole pair with six normal-priority CPU workers. Insert the following just before `live=0` in the same Bash script. Use a fresh output directory for each pair.

```bash
workers=()
trap 'kill "${workers[@]}" 2>/dev/null || true; wait' EXIT
for i in {1..6}; do
  python3 -c 'while True: pass' &
  workers+=("$!")
done
sleep 5
```

## Read the results

The control launches two fresh copies of the same pinned 800 × 600 graphical viewer. It checks that each browser received the other player's exact stream. It interleaves the original 20-byte inputs in seat order, then submits each pair to both viewers through independent loopback WebSockets. The same viewer performs preflight gestures, simulation, checkpoint hashing, draw coalescing and framebuffer readback. Each connection has the same 50-tick maximum outstanding window.

- **Scheduled to native** measures each original 16 ms tick deadline through the return from Raylib's `end_drawing`. A draw that covers several ticks gives each tick its own latency. This is the common endpoint for both runs. Neither measurement includes scanout.
- **Event to native** starts at each of the 128 movement and button transitions per player. Playwright measures actual browser events. The control replays their offsets from the original start. When an event occurred late, its input waits until that offset. The tick deadline stays fixed. Control event latency is a replay estimate.
- **Scheduled to browser** includes the wait for the browser animation frame after native confirmation. Only Playwright measures it.

The control writes `control.json` and two `graphics-*.jsonl` logs in a new directory. The existing independent audit verifies the replayed actions, all 2,050 checkpoints, the result and final pixels. The comparison requires identical checkpoints and results across all four logs and equal framebuffer digests wherever sampled ticks coincide, including the final tick. Draw counts can differ. Each direction must meet p95 ≤ 50 ms, p99 ≤ 100 ms and maximum ≤ 200 ms. The comparison checks scheduled native latency on both runs and replayed event latency on the control. Playwright remains authoritative for live input, browser presentation and durable edits.

The control removes Chromium, browser capture, WebRTC, ts-drp, durable writes and the browser HUD together. It retains the local socket, simulator, renderer and verification work. Differences include contention from all removed components, Python scheduling of prepacked messages and host load between runs. This experiment cannot attribute a latency difference to ts-drp alone.

## Paired observations on Boat, 2026-12-28

One eight-vCPU, 16 GB Linux VM used Mesa llvmpipe, four rendering threads per viewer and the shaped UDP path above. The integration tree was `62cf087dbff3e428ac15e1d3cf1afc043bba1330` with the #155 graphical fixture. Both arms used Crimson `807a1347e75cb13d5a6b861b86f1fe02a8bc05cd` without the optional sprite colour cache. Each row pairs a separate live match with its own control. Values are the slower seat's p95 in milliseconds.

| CPU workers | Control scheduled to native | Live scheduled to native | Control event to native | Live event to native | Live scheduled to browser |
| ----------: | --------------------------: | -----------------------: | ----------------------: | -------------------: | ------------------------: |
|    0, run A |                       10.71 |                    14.22 |                   21.26 |                34.25 |                     27.70 |
|    0, run B |                       10.57 |                    18.08 |                   20.83 |                39.18 |                     31.40 |
|    6, run A |                       20.07 |                    45.15 |                   28.87 |                55.93 |                     59.00 |
|    6, run B |                       31.57 |                    64.29 |                   37.83 |                76.80 |                     77.20 |

The control met both native timing budgets in all four runs. Both idle integrations passed. Under load both integrations exceeded the live event and browser p95 limits. Run B also exceeded the scheduled native p95 limit. In that pair the live viewers drew 1,702 and 1,682 frames while the controls drew 2,014 and 2,005. All four logs in every pair agreed on every checkpoint, the result and all common framebuffer samples, including the final frame.
