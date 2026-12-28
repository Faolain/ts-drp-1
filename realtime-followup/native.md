# Measuring the optional native sprite colour cache

The native viewer uses the pinned renderer’s own colour functions and its existing draw order. With `CRIMSON_CACHE_SPRITE_COLOURS=1`, four bounded caches reuse the pure calculations for matching input values until the viewer closes. Each cache holds at most 512 combinations. The option is off by default. No game installation, visual assets, executable, screenshot, core dump, browser profile or credential is included.

## Results

**The creature drawing pass consumed 17.66% less CPU in the alternating trial. All four live matches failed their original gates.** The stock half took 1,523.45 ms of game thread CPU and the cached half took 1,254.37 ms. Separate complete single-viewer runs measured 3,029.84 ms for stock, 2,514.00 ms for the initial cache and 2,463.22 ms for the final opt-in version. All 2,050 framebuffer hashes agreed across these three verified replays. CPU savings in this part of the renderer did not yield a reliable end-to-end latency improvement.

Each row takes the slower seat independently per p95 metric. Draw, browser and event times are in milliseconds. The number of confirmed edits is the count saved by the fixture, including late confirmations. The two cached runs missed the edit deadline, so they use diagnostic timings from the partial records. Independent playback verified both seats' 2,050 checkpoints, outcomes, final frame hashes and 128 key/button transitions in each direction for each trial.

| Trial | CPU competitors | Steal | Draw p95 | Browser p95 | Event p95 | Confirmations |
|---|---:|---:|---:|---:|---:|---:|
| before | 6 | 33.57% | 57.08 | 333.9 | 404.82 | 4 |
| after | 6 | 36.45% | 56.08 | 393.4 | 328.35 | 4, last at 33.45 s |
| stock | 0 | 46.34% | 36.69 | 137.8 | 124.46 | 4 |
| cache | 0 | 46.29% | 35.61 | 141.1 | 134.68 | 3, last at 33.65 s |

## Reproduction

Run on a disposable Linux clone only. This changes its working files and index. The original run used a large 8-vCPU Boat clone with no inherited environment or snapshots. Use the pinned installation and dependencies documented in the project, including an authorized graphics installation at `/tmp/graphics-install`, display `:0`, the upstream game checkout at `/home/user/crimson-pinned` and the project under `/home/user/review-stack`. Use `compose.sh` in a full clone to create the prepared stack. Check out its printed temporary commit. Copy these scripts and patches, including full-doc.md, to an empty `/tmp/load` and run `bash reproduce.sh` there. The script verifies the original project tree and game revision and applies the same #155 lab stack used by the previous runs. The stock runner is identical to 7ec5e031a. The native patch corresponds to 5e3b8069c, and the opt-in change to 4836f01ff. No network setup for the private game directory is included.

The original run staged the scripts in several steps. The reproduction script combines them and runs the small helper test between trials. The original first helper check ran before the first candidate match's gameplay, during setup. It repeats for the final opt-in code. Test output covers 192 combinations of tint, energy, health, fading and shadow flags, compared directly to the pinned renderer.

## How to read the evidence

Each live trial runs two Chromium contexts and two independent graphical viewers at 800 × 600 with four llvmpipe workers apiece. It uses the fresh browser controls, split world and input rooms, four creator edits and private UDP delay of 1 ± 1 ms in each direction. `before` and `after` used six continuously running normal-priority Python CPU competitors. The latter was the original cache implementation before adding the environment switch. `stock` and `cache` had no added competitors. The latter explicitly enabled the final switch. All browser and event timing limits stayed at 50 / 100 / 200 ms for p95 / p99 / maximum respectively. The browser interval runs from the scheduled tick to the animation frame after receipt of the native acknowledgement. Event latency runs from a key or button event to completion of the remote draw. Raw Playwright and independent audit results retain failures. The host reports substantial CPU steal, so these trials cannot isolate small live latency changes.

The independent reference tests use one viewer and the upstream replay for all 2,050 ticks and verify every checkpoint and the final result. The pixel tests read back the complete RGBA framebuffer on every draw. These timings include extra readbacks. Their wall times are unsuitable as interactive latency measurements. The paired test alternates stock, cache, cache, stock on adjacent ticks of one verified replay, starting and stopping the game thread CPU clock immediately around the pinned draw_creatures call. Each variant draws 1,025 frames, and all nine sampled frames are compared to a stock replay. This isolates the CPU used by creature submission. It excludes the driver’s other threads and subsequent presentation.

Run `shasum -a 256 -c SHA256SUMS` on the original archive before deriving new files. Use `python3 verify.py` to compare reference frame hashes and both seats' checkpoint, outcome and final framebuffer records. Use `python3 summarize.py before after stock cache` for per-stage timings and CPU pressure. The reported timings are nearest-rank p50, p95, p99 and maximum in milliseconds. For interrupted runs, `diagnose.py` extracts the complete input and timing arrays from each seat's saved partial trace, when available, into a separate temporary directory. It runs the same audit without changing the failure verdict. These extra checks require the pinned environment. The diagnostic summary and separate audit retain the result.
